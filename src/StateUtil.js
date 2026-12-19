import { TUtil } from "./TUtil.js";
import { TModelFactory } from "./TModelFactory.js";

const TMODEL_REF_KEY = "__targetjsTModelRef";

/*
 * These fields are reconstructed separately or must be connected to the
 * current DOM rather than copied from the old tree.
 */
const EXCLUDED_RUNTIME_FIELDS = new Set([
    "_state",
    "targets",
    "targetDefinitions",
    "restoringRuntime",
    "restoredUsesExistingDom",
    
        
    "particleRenderer",
    "particleRuntime",
    "particleSyncPromise",
    "explodeCapturePromise",
    "layoutCompleteWaiters",
    "isPrevTargetUpdated",
    
    "type",
    "oid",
    "oidNum",
    "originalId",

    "parent",
    "allChildrenList",
    "allChildrenMap",  
    "bracket",

    "$dom",
    "viewport",

    "visibilityStatus",
    "currentStatus",
    "dirtyLayout",
    "originWindowEpoch",
    "hasDomNow",
    "isNowVisible",

    "domHeightTimestamp",
    "domWidthTimestamp",

    "lastBatch",
    "waapiBatch",
    "finalKeyframe",
    "finalRawFrame"
]);

const CHILD_OPERATION_FIELDS = [
    "addedChildren",
    "deletedChildren",
    "movedChildren"
];

   
const RUNTIME_TIMESTAMP_FIELDS = new Set([
    "lastUpdate",
    "scheduleTimeStamp",
    "completeTime",
    "creationTime",
    "activationTime",
    "catchupAt",
    "startTime",
    "segmentStartTime",
    "pausedAt",
    "lastResizeHandledTime"
]);

const TARGET_RUNTIME_FIELDS = [
    "originalTargetName",
    "originalTModel",
    "invokerTargetName",
    "invokerTModel"
];

/**
 * Creates and restores in-memory TargetJS runtime snapshots.
 *
 * The snapshot is not JSON serialization. Functions and non-plain class
 * instances remain shared references.
 */
class StateUtil {

    static rebaseRuntimeTimes(value, offset, seen = new WeakSet()) {
        if (!value || typeof value !== "object" || offset === 0 || StateUtil.isTModel(value) || seen.has(value)) {
            return;
        }

        seen.add(value);

        if (value instanceof Map) {
            for (const mapValue of value.values()) {
                StateUtil.rebaseRuntimeTimes(mapValue, offset, seen);
            }

            return;
        }

        if (value instanceof Set) {
            for (const item of value) {
                StateUtil.rebaseRuntimeTimes(item, offset, seen);
            }

            return;
        }

        for (const key of Object.keys(value)) {
            const propertyValue = value[key];

            if (RUNTIME_TIMESTAMP_FIELDS.has(key) && Number.isFinite(propertyValue) && propertyValue > 0) {
                value[key] = propertyValue + offset;
                continue;
            }

            StateUtil.rebaseRuntimeTimes(propertyValue, offset, seen);
        }
    }

    static isPlainObject(value) {
        if (!value || typeof value !== "object") {
            return false;
        }

        const prototype = Object.getPrototypeOf(value);

        return (prototype === Object.prototype || prototype === null);
    }
    
    static cloneUnboundTargets(targets) {
        const cloned = TUtil.cloneTargetDefinition(targets);

        for (const target of Object.values(cloned)) {
            if (!StateUtil.isPlainObject(target)) {
                continue;
            }

            for (const key of Object.keys(target)) {
                const value = target[key];

                if (typeof value === "function" && value.__isBoundTargetMethod) {
                    target[key] = value.__targetjsSource || value;
                }
            }
        }

        return cloned;
    }

    static isTModel(value) {
        return Boolean(
            value &&
            typeof value === "object" &&
            typeof value.oid === "string" &&
            value.targets &&
            typeof value.state === "function" &&
            typeof value.getChildren === "function"
        );
    }

    static isTModelReference(value) {
        return value !== null && typeof value === "object" && Object.hasOwn(value, TMODEL_REF_KEY) && StateUtil.isPlainObject(value);
    }

    static createTModelReference(tmodel) {
        return { [TMODEL_REF_KEY]: tmodel.oid };
    }

    static encodeValue(value, seen = new WeakMap()) {
        if (value === null || value === undefined || typeof value !== "object") {
            return value;
        }

        if (StateUtil.isTModel(value)) {
            const parent = value.getParent?.();

            if (parent && typeof value.exists === "function" && !value.exists()) {
                return undefined;
            }

            return StateUtil.createTModelReference(value);
        }
        
        if (seen.has(value)) {
            return seen.get(value);
        }

        if (value instanceof Date) {
            return new Date(value.getTime());
        }

        if (value instanceof Map) {
            const copy = new Map();
            seen.set(value, copy);

            for (const [key, mapValue] of value) {
                copy.set(StateUtil.encodeValue(key, seen), StateUtil.encodeValue(mapValue, seen));
            }

            return copy;
        }

        if (value instanceof Set) {
            const copy = new Set();

            seen.set(value, copy);

            for (const item of value) {
                copy.add(StateUtil.encodeValue(item, seen));
            }

            return copy;
        }

        if (Array.isArray(value)) {
            const copy = [];

            seen.set(value, copy);

            for (const item of value) {
                copy.push(StateUtil.encodeValue(item, seen));
            }

            return copy;
        }

        if (!StateUtil.isPlainObject(value)) {
            return value;
        }

        const copy = {};

        seen.set(value, copy);

        for (const [key, propertyValue] of Object.entries(value)) {
            copy[key] = StateUtil.encodeValue(
                propertyValue,
                seen
            );
        }

        return copy;
    }


    static decodeValue(value, tmodelIdMap, seen = new WeakMap()) {
        if (value === null || typeof value !== "object") {
            return value;
        }

        if (seen.has(value)) {
            return seen.get(value);
        }

        if (Array.isArray(value)) {
            const copy = new Array(value.length);
            seen.set(value, copy);

            for (let index = 0; index < value.length; index++) {
                copy[index] = StateUtil.decodeValue(value[index], tmodelIdMap, seen);
            }

            return copy;
        }

        if (value instanceof Date) {
            return new Date(value.getTime());
        }

        if (value instanceof Map) {
            const copy = new Map();
            seen.set(value, copy);

            for (const [key, mapValue] of value) {
                copy.set(
                    StateUtil.decodeValue(key, tmodelIdMap, seen),
                    StateUtil.decodeValue(mapValue, tmodelIdMap, seen)
                );
            }

            return copy;
        }

        if (value instanceof Set) {
            const copy = new Set();
            seen.set(value, copy);

            for (const item of value) {
                copy.add(StateUtil.decodeValue(item, tmodelIdMap, seen));
            }

            return copy;
        }

        const prototype = Object.getPrototypeOf(value);

        if (prototype !== Object.prototype && prototype !== null) {
            return value;
        }

        if (Object.prototype.hasOwnProperty.call(value, TMODEL_REF_KEY)) {
            return tmodelIdMap[value[TMODEL_REF_KEY]] ?? value;
        }

        const copy = {};
        seen.set(value, copy);

        for (const key of Object.keys(value)) {
            copy[key] = StateUtil.decodeValue(value[key], tmodelIdMap, seen);
        }

        return copy;
    }

    static resolveTModelReferencesInPlace(value, tmodelIdMap, seen = new WeakSet(), clearUnresolved = false) {
        if (value === null || value === undefined || typeof value !== "object") {
            return value;
        }

        if (StateUtil.isTModelReference(value)) {
            const resolved = tmodelIdMap[value[TMODEL_REF_KEY]];

            if (resolved) {
                return resolved;
            }

            return clearUnresolved ? undefined : value;
        }

        if (seen.has(value)) {
            return value;
        }

        seen.add(value);

        if (value instanceof Date) {
            return value;
        }

        if (value instanceof Map) {
            if (!value.size) { return value; }
            const entries = [...value.entries()];

            value.clear();

            for (const [key, mapValue] of entries) {
                const resolvedKey = StateUtil.resolveTModelReferencesInPlace(key, tmodelIdMap, seen, clearUnresolved);
                const resolvedValue = StateUtil.resolveTModelReferencesInPlace(mapValue, tmodelIdMap, seen, clearUnresolved);

                value.set(resolvedKey, resolvedValue);
            }

            return value;
        }

        if (value instanceof Set) {
            if (!value.size) { return value; }
            const entries = [...value];

            value.clear();

            for (const item of entries) {
                value.add(StateUtil.resolveTModelReferencesInPlace(item, tmodelIdMap, seen, clearUnresolved));
            }

            return value;
        }

        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index++) {
                value[index] = StateUtil.resolveTModelReferencesInPlace(value[index], tmodelIdMap, seen, clearUnresolved);
            }

            return value;
        }

        if (!StateUtil.isPlainObject(value)) {
            return value;
        }

        for (const key of Object.keys(value)) {
            const item = value[key];
            if (item === null || typeof item !== "object") { continue; }
            const resolved = StateUtil.resolveTModelReferencesInPlace(item, tmodelIdMap, seen, clearUnresolved);
            if (resolved !== item) { value[key] = resolved; }
        }

        return value;
    }

    static clearMaterializedChildOperations(state) {
        if (!state) {
            return;
        }

        for (const key of CHILD_OPERATION_FIELDS) {
            if (Array.isArray(state[key])) {
                state[key].length = 0;
            } else {
                state[key] = [];
            }
        }

        if (!state.lastChildrenUpdate) {
            state.lastChildrenUpdate = { additions: [], deletions: [] };

            return;
        }

        state.lastChildrenUpdate.additions = [];
        state.lastChildrenUpdate.deletions = [];
    }
    
    static exportRuntimeState(tmodel) {
        const fields = {};

        for (const key of Object.keys(tmodel)) {
            if (EXCLUDED_RUNTIME_FIELDS.has(key) || tmodel.excludeRuntimeSnapshotField?.(key)) {
                continue;
            }

            fields[key] = tmodel[key];
        }

        const additionalFields = tmodel.getRuntimeSnapshotFields?.();

        if (additionalFields) {
            Object.assign(fields, additionalFields);
        }

        const runtime = StateUtil.encodeValue({
            state: tmodel.state(),
            fields
        });

        StateUtil.clearMaterializedChildOperations(runtime.state);

        if (!tmodel.particleRenderer) { return runtime; }

        // GPU programs survive a checkpoint. Their promises, wait callbacks
        // and RAF queues belong to the old runtime. Only edit the cloned data.
        const now = TUtil.now();
        for (const state of runtime.fields.childRuntimeStates ?? []) {
            if (!state) { continue; }
            if (state.startRequested || state.startQueued) { state.started = true; }
            state.startQueued = false;
            for (const execution of Object.values(state.executions ?? {})) {
                delete execution.resolve;
                delete execution.cancelWait;
                // Start the next frame from the saved step. A fresh page has
                // a different clock, and GPU initialization can take time.
                if (execution.kind === "render" || execution.kind === "runtime") {
                    execution.segmentStartTime = 0;
                    delete execution.pausedAt;
                } else if (execution.kind === "interval" && execution.waiting && execution.startTime > 0) {
                    const elapsed = Math.max(0, now - execution.startTime);
                    execution.interval = Math.max(0, execution.interval - elapsed);
                    execution.waiting = false;
                    execution.startTime = 0;
                }
            }
        }
        for (const [i, entry] of (runtime.fields.childHandleRuntimeStates ?? []).entries()) {
            const child = tmodel.childHandles[i];
            if (child.layoutX !== undefined) { entry.layoutX = child.layoutX; }
            if (child.layoutY !== undefined) { entry.layoutY = child.layoutY; }
        }

        return runtime;
    }
    
    // The exporting page and the browser have different performance clocks.
    // Only move engine clocks. A user's data may also have a field called
    // startTime or lastUpdate (for example in a completed fetch response).
    static rebasePortableTimes({ state, fields }, offset) {
        const seen = new WeakSet();
        const adjustTargets = targets => {
            for (const target of Object.values(targets || {})) {
                if (!target || typeof target !== "object" || seen.has(target)) {
                    continue;
                }
                seen.add(target);
                for (const key of RUNTIME_TIMESTAMP_FIELDS) {
                    if (Number.isFinite(target[key]) && target[key] > 0) {
                        target[key] += offset;
                    }
                }
            }
        };
        adjustTargets(state.targetValues);
        for (const child of fields.childHandleRuntimeStates || []) {
            adjustTargets(child.targetValues);
        }
        StateUtil.rebaseRuntimeTimes(fields.childRuntimeStates, offset, seen);
        StateUtil.rebaseRuntimeTimes(fields.childTransitions, offset, seen);
    }

    static importRuntimeState(tmodel, runtime, tmodelIdMap, { timeOffset = 0, bootstrapRoot, reuseModels, consumeDecoded } = {}) {
        // A portable decode allocates its own containers on each restore.
        // Memory checkpoints can be restored repeatedly and need a copy.
        const restored = consumeDecoded
            ? StateUtil.resolveTModelReferencesInPlace(runtime, tmodelIdMap)
            : StateUtil.decodeValue(runtime, tmodelIdMap);
        if (bootstrapRoot || reuseModels) {
            StateUtil.rebasePortableTimes(restored, timeOffset);
        } else {
            StateUtil.rebaseRuntimeTimes(restored, timeOffset);
        }

        tmodel._state = restored.state || {};

        for (const [key, value] of Object.entries(restored.fields || {})) {
            if (EXCLUDED_RUNTIME_FIELDS.has(key)) {
                continue;
            }

            tmodel[key] = value;
        }

        StateUtil.clearMaterializedChildOperations(tmodel._state);
        
        tmodel.childrenUpdateFlag = false;

        tmodel.$dom = null;
        tmodel.viewport = undefined;
        tmodel.hasDomNow = false;

        tmodel.lastBatch = undefined;
        tmodel.waapiBatch = undefined;
        tmodel.finalKeyframe = undefined;
        tmodel.finalRawFrame = undefined;

        tmodel.restoreRuntimeDerivedState?.();
        for (const [i, child] of (tmodel.childHandles ?? []).entries()) {
            const saved = runtime.fields.childHandleRuntimeStates?.[i];
            if (saved?.layoutX !== undefined) { child.layoutX = saved.layoutX; }
            if (saved?.layoutY !== undefined) { child.layoutY = saved.layoutY; }
        }

        return tmodel;
    }

    static createRuntimeSnapshot(tmodel) {
        tmodel.getChildren?.();

        const children = [...(tmodel.allChildrenList ?? [])];
        const targetDefinitions = TUtil.cloneTargetDefinition(tmodel.targetDefinitions);

        return {
            ...(tmodel.particleRenderer ? {
                gpu: {
                    texture: !!(tmodel.explodeChildrenState && tmodel.explodeChildrenState.renderer !== "dom" &&
                        (tmodel.explodeCapturePromise || tmodel.particleRenderer.explodeSourceCanvas ||
                         tmodel.particleRenderer.explodeTextureReady)),
                    surfaces: Array.from(tmodel.gpuSurfaceModels ?? [], child => child.oid)
                }
            } : {}),
            ...(tmodel.gpuSurfaceOwner ? { gpuOwnerOid: tmodel.gpuSurfaceOwner.oid } : {}),
            oid: tmodel.oid,
            oidNum: tmodel.oidNum ?? 0,
            originalId: tmodel.originalId,
            type: tmodel.type,
            usesExistingDom: tmodel.targets?.domIsland === true ||
                tmodel.targets?.reuseDomDefinition === true ||
                tmodel.originalTargetNames?.includes("$dom"),
            targets: StateUtil.encodeValue(targetDefinitions),
            targetRuntime: StateUtil.exportTargetRuntime(tmodel),
            runtime: StateUtil.exportRuntimeState(tmodel),
            children: children.map(child => StateUtil.createRuntimeSnapshot(child))
        };
    }
    
    static createWithIdentity(snapshot, TModelClass, GpuModelClass) {
        if (typeof TModelClass !== "function") {
            throw new TypeError("A TModel constructor is required.");
        }

        const targets = StateUtil.encodeValue(snapshot.targets);

        const options = {
            restoringRuntime: true,
            usesExistingDom: snapshot.usesExistingDom === true
        };

        // A GPU host may have been promoted at runtime. Its original
        // declaration alone does not always select the particle factory.
        const tmodel = snapshot.gpu && GpuModelClass
            ? new GpuModelClass(snapshot.type, targets, snapshot.oid, options)
            : TModelFactory.create(
                snapshot.type,
                targets,
                (type, targets, oid, options) => new TModelClass(type, targets, oid, options),
                snapshot.oid,
                options
            );
        tmodel.type = snapshot.type;
        tmodel.oid = snapshot.oid;
        tmodel.oidNum = snapshot.oidNum ?? 0;

        if (snapshot.originalId !== undefined) {
            tmodel.originalId = snapshot.originalId;
        } else {
            delete tmodel.originalId;
        }

        /*
         * Tree relationships are restored without using addChild().
         */
        tmodel.parent = undefined;
        tmodel.allChildrenList = [];
        tmodel.allChildrenMap = {};

        return tmodel;
    }

    static attachRestoredChild(parent, child) {
        child.parent = parent;

        parent.allChildrenList.push(child);
        parent.allChildrenMap[child.oid] = child;

        return child;
    }

    // Reuse mounted models so references held by the parent, example view
    // and callbacks still point to the same objects. Rebind from the original
    // declaration to discard targets added after the checkpoint.
    static resetScopedModel(model, saved, consumeDecoded = false) {
        const { parent, bracket } = model;
        for (const key of Object.keys(model)) {
            if (EXCLUDED_RUNTIME_FIELDS.has(key) || model.excludeRuntimeSnapshotField?.(key)) { continue; }
            if (!Object.hasOwn(saved.runtime.fields, key)) { delete model[key]; }
        }
        model._state = {};
        model.parent = undefined;
        model.bracket = undefined;
        model.$dom = null;
        model.restoringRuntime = true;
        model.restoredUsesExistingDom = saved.usesExistingDom;
        model.targetDefinitions = consumeDecoded ? saved.targets : StateUtil.encodeValue(saved.targets);
        model.targets = StateUtil.encodeValue(saved.targets);
        try {
            model.initTargets();
        } finally {
            model.restoringRuntime = false;
            model.parent = parent;
            model.bracket = bracket;
        }
        model.allChildrenList = [];
        model.allChildrenMap = {};
        model.gpuSurfaceModels?.clear();
        return model;
    }

    static fromRuntimeSnapshot(snapshot, TModelClass, options = {}) {
        if (!snapshot) {
            throw new TypeError("A runtime snapshot is required.");
        }

        // Prototype lookup lets references to a live parent resolve without
        // copying sibling models into the restored tree or its registry.
        const tmodelIdMap = Object.create(options.externalModels ?? Object.prototype);
        const models = [];
        const imports = [];

        const buildTree = (modelSnapshot, parent) => {
            // The browser bootstrap creates tRoot methods that can close over
            // that exact instance. Keep it when adopting server-rendered HTML.
            const live = options.reuseModels?.get(modelSnapshot.oid);
            let tmodel;
            if (live) {
                tmodel = StateUtil.resetScopedModel(live, modelSnapshot, options.consumeDecoded);
            } else if (!parent && options.bootstrapRoot) {
                tmodel = options.bootstrapRoot;
            } else {
                // BaseModel increments the counter even for an explicit OID.
                // Recreating a deleted child must not consume a new name.
                const { oidCounters, GpuModelClass } = options;
                const oid = modelSnapshot.oid;
                const counter = oidCounters && Object.getOwnPropertyDescriptor(oidCounters, oid);
                try {
                    tmodel = StateUtil.createWithIdentity(modelSnapshot, TModelClass, GpuModelClass);
                } finally {
                    if (counter) { Object.defineProperty(oidCounters, oid, counter); }
                    else if (oidCounters) { delete oidCounters[oid]; }
                }
            }
            if (tmodel === options.bootstrapRoot) {
                tmodel.allChildrenList = [];
                tmodel.allChildrenMap = {};
            }

            tmodelIdMap[tmodel.oid] = tmodel;
            models.push(tmodel);

            if (parent) {
                StateUtil.attachRestoredChild(parent, tmodel);
            }

            imports.push({ tmodel, snapshot: modelSnapshot, runtime: modelSnapshot.runtime, targetRuntime: modelSnapshot.targetRuntime });

            for (const childSnapshot of modelSnapshot.children || []) {
                buildTree(childSnapshot, tmodel);
            }

            return tmodel;
        };

        const root = buildTree(snapshot, undefined);

        for (const tmodel of models) {
            StateUtil.resolveTModelReferencesInPlace(tmodel.targets, tmodelIdMap);
        }

        for (const { tmodel, targetRuntime } of imports) {
            StateUtil.applyTargetRuntime(tmodel, targetRuntime, tmodelIdMap);
        }
       
        for (const { tmodel, runtime } of imports) {
            StateUtil.importRuntimeState(tmodel, runtime, tmodelIdMap, options);
        }

        const runtimeReferenceMap = Object.assign(Object.create(options.externalModels ?? Object.prototype), tmodelIdMap);

        const groups = [];
        let hasGpuChildren = false;
        const addGroup = node => {
            if (!node.isGpuGroup) { return; }
            groups.push(node);
            runtimeReferenceMap[node.oid] = node;
            for (const child of node.logicalChildren ?? []) { addGroup(child); }
        };
        for (const { tmodel, snapshot: saved } of imports) {
            for (const child of tmodel.childHandles ?? []) {
                hasGpuChildren = true;
                runtimeReferenceMap[child.oid] = child;
            }
            for (const node of tmodel.gpuTreeRoots ?? []) { addGroup(node); }
            if (saved.gpuOwnerOid && tmodelIdMap[saved.gpuOwnerOid]) {
                Object.defineProperty(tmodel, "gpuSurfaceOwner", {
                    value: tmodelIdMap[saved.gpuOwnerOid], writable: true, configurable: true
                });
            }
            for (const oid of saved.gpu?.surfaces ?? []) {
                if (tmodelIdMap[oid]) { tmodel.registerTModelSurface(tmodelIdMap[oid]); }
            }
        }

        // Handle references only become resolvable after restoreRuntimeDerivedState.
        const seen = new WeakSet();
        const resolve = value => StateUtil.resolveTModelReferencesInPlace(value, runtimeReferenceMap, seen, true);
        for (const { tmodel, runtime } of imports) {
            if (hasGpuChildren || groups.length) {
                for (const key of Object.keys(runtime.fields ?? {})) {
                    if (EXCLUDED_RUNTIME_FIELDS.has(key) || !Object.hasOwn(tmodel, key)) { continue; }
                    const value = tmodel[key];
                    const resolved = resolve(value);
                    if (resolved !== value) { tmodel[key] = resolved; }
                }
                resolve(tmodel.particleRuntime?.restoredGroups);
            }
            resolve(tmodel.targets);
            resolve(tmodel._state);
            resolve(tmodel.updatingChildrenMap);
            resolve(tmodel.animatingChildrenMap);
            resolve(tmodel.activeChildrenMap);
            for (const child of tmodel.childHandles ?? []) {
                resolve(child.targets);
                resolve(child.targetValues);
            }
        }
        for (const group of groups) {
            resolve(group.targets);
            resolve(group.actualValues);
            resolve(group.deferredChildren);
        }

        if (options.externalModels) { Object.setPrototypeOf(runtimeReferenceMap, null); }
        return {
            root,
            tmodelIdMap: runtimeReferenceMap,
            models
        };
    }
    
    static exportTargetRuntime(tmodel) {
       const result = {};

       for (const [targetName, target] of Object.entries(tmodel.targets)) {
           if (!StateUtil.isPlainObject(target)) {
               continue;
           }

           const runtime = {};

           for (const field of TARGET_RUNTIME_FIELDS) {
               if (!Object.prototype.hasOwnProperty.call(target, field)) {
                   continue;
               }

               if ((field === "childAction") && Array.isArray(target[field])) {
                   runtime[field] = target[field].filter(child => child?.exists?.());
               } else {
                   runtime[field] = target[field];
               }
           }

           if (Object.keys(runtime).length) {
               result[targetName] = StateUtil.encodeValue(runtime);
           }
       }

       return result;
   }

    static applyTargetRuntime(tmodel, encodedTargetRuntime, tmodelIdMap) {
        for (const [targetName, encodedRuntime] of Object.entries(encodedTargetRuntime || {})) {
            const target = tmodel.targets[targetName];

            if (!target) {
                continue;
            }

            const runtime = StateUtil.decodeValue(encodedRuntime, tmodelIdMap);
            Object.assign(target, runtime);
        }
    }
}

export { StateUtil };