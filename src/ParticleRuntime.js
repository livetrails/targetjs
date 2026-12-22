import { ParticleUtil } from "./ParticleUtil.js";
import { TargetUtil } from "./TargetUtil.js";
import { TargetExecutor } from "./TargetExecutor.js";
import { TUtil } from "./TUtil.js";
import { getManager, getRunScheduler, getTargetManager } from "./App.js";
import { TargetParser } from "./TargetParser.js";

/**
 * Executes lightweight GPU-child TargetJS runtime behavior.
 *
 * Logical runtime state remains on ParticleTModel so it can participate
 * in normal runtime snapshot/restore.
 */
class ParticleRuntime {
    constructor(tmodel) {
        this.tmodel = tmodel;
        this.activeTargets = [];
        this.restoredMainIndexes = [];
        this.restoredActivationSequences = [];
        this.restoredImperativeExecutions = [];
        this.activeRenderExecutions = new Set();
        this.animationFrameRequested = false; 
        this.startQueue = [];
        this.startQueueIndex = 0;
        this.disposed = false;
        this.animationFrameId = undefined;
        this.loopQueue = [];
        this.queuedLoops = new WeakMap();
        this.runningLoops = new WeakMap();
        this.imperativeCompletionFrame = undefined;
        this.originalCompletionFrame = undefined;
        this.visibilityPaused = false;
        this.restorePending = false;
        this.propertyOwners = new WeakMap();
        this.groupAnimations = new Map();
        this.stepWakeQueued = false;
        this.imperativeSequenceCount = 0;
        // Collect imperative GPU animations started synchronously by a runtime function.
        this.currentFunctionActions = undefined;
    }

    // The viewer needs one event per declaration, including callbacks that
    // return undefined. Keep the counters off the serialized particle state.
    recordChildExecution(index, key, notify = true) {
        const manager = getManager();
        if (!manager?.trackTargetExecution || !key) { return; }
        const child = this.tmodel.childHandles[index];
        if (!child) { return; }
        let factoryKey = this.tmodel.childRuntimeStates[index]?.originalTargetName;
        let factories;
        if (child.parent === this.tmodel) {
            if (!factoryKey) { return; }
            factories = this.executionSources ??= new Map();
        } else {
            // Nested leaves share their GPU owner's storage. The collection
            // name comes from addChildrenTree, e.g. ring.children[0].
            if (!child.parent?.isGpuGroup || child.parent.disposed) { return; }
            factoryKey = /^(children|addChildren)\[\d+\]$/.exec(child.type)?.[1];
            if (!factoryKey) { return; }
            const groups = this.groupExecutionSources ??= new WeakMap();
            factories = groups.get(child.parent);
            if (!factories) {
                factories = new Map();
                groups.set(child.parent, factories);
            }
        }
        let fields = factories.get(factoryKey);
        if (!fields) {
            if (!ParticleUtil.isChildrenTarget(factoryKey)) { return; }
            fields = new Map();
            factories.set(factoryKey, fields);
        }
        let source = fields.get(key);
        if (!source) {
            source = { factoryKey, key, active: 0 };
            fields.set(key, source);
        }
        if (notify) { manager.recordTargetExecution(child, key, "value", source); }
        return source;
    }

    // A segment can be paused before its clock starts. Wait for the manager's
    // first pauseOn decision instead of counting it during registration.
    childAnimationPaused(execution) {
        return this.visibilityPaused || execution.pausedAt !== undefined ||
            (!execution.segmentStartTime && !!execution.pauseOn);
    }

    trackChildAnimation(execution, source) {
        const resolve = execution.resolve;
        if (!source || !resolve || resolve.particleSource === source) { return; }
        // Completion, replacement, removal and disposal all consume this resolver
        // once. Keep the tag on the callback, out of saved particle state.
        const finish = () => {
            if (!finish.particlePaused) { source.active--; }
            resolve();
        };
        finish.particleSource = source;
        finish.particlePaused = this.childAnimationPaused(execution);
        if (!finish.particlePaused) { source.active++; }
        execution.resolve = finish;
    }

    setChildAnimationPaused(execution, paused) {
        const observer = execution.resolve;
        const source = observer?.particleSource;
        if (!source || observer.particlePaused === paused) { return; }
        observer.particlePaused = paused;
        if (paused) {
            source.active--;
        } else if (++source.active === 1) {
            // The viewer can be asleep after every instance stopped moving.
            this.recordChildExecution(execution.index, source.key);
        }
    }

    // The viewer samples direct setTarget calls on the owner's event.
    // Keep one entry per property, outside animation and snapshot state.
    recordImmediateGroupWrite(writes, group, property, originalTargetName, originalTModel) {
        let fields = writes.get(group);
        if (!fields) {
            fields = new Map();
            writes.set(group, fields);
        }
        let write = fields.get(property);
        if (!write) {
            write = { isImperative: true, epoch: 0 };
            fields.set(property, write);
        }
        write.originalTargetName = originalTargetName;
        write.originalTModel = originalTModel;
        write.lastUpdate = TUtil.now();
        write.epoch++;
    }

    // A group has no particle index. Its target value stays live across
    // every segment and loop, so reporting the start is sufficient.
    recordGroupExecution({ group, targetKey, targetValue }) {
        const manager = getManager();
        if (!manager?.trackTargetExecution || this.disposed || group.disposed) { return; }
        if (targetValue.declarationKey || targetValue.originalTargetName) {
            manager.recordTargetExecution(group, targetKey, "value");
        }
    }

    // A viewer can attach after a program starts. Only on attachment, pick
    // up in-flight segments without invoking value() or replaying old actions.
    reportActiveChildExecutions() {
        for (const tracks of this.groupAnimations.values()) {
            for (const record of tracks.values()) { this.recordGroupExecution(record); }
        }
        for (const execution of this.activeRenderExecutions) {
            if (execution.imperativeKey || execution.cancelled || execution.kind === "group") { continue; }
            const { index, targetIndex } = execution;
            const key = this.tmodel.childRuntimePrograms[index]?.[targetIndex]?.key;
            const paused = execution.resolve?.particlePaused ?? this.childAnimationPaused(execution);
            this.trackChildAnimation(execution, this.recordChildExecution(index, key, !paused));
        }
    }

    registerChild(index, originalTargetName, compiled) {
        const hasRuntime = compiled.runtimeTargets.some(target => target.requiresRuntime !== false);
        
        this.tmodel.childRuntimePrograms[index] = compiled.runtimeTargets;

        this.tmodel.childRuntimeStates[index] = {
            originalTargetName,
            nextTargetIndex: 0,
            activationCount: 0,
            executions: {},
            startRequested: false,
            startQueued: false,
            renderReady: false,
            started: false,
            done: !hasRuntime,
            targetCycles: {},
            loopTargets: {},
            mainFinished: false,
        };

        if (hasRuntime) {
            TargetUtil.markCompiledChildPending(this.tmodel, this.tmodel.childRuntimeStates[index]);
        }

        // Literals and compiled functions such as x() can be assigned before
        // the runtime program starts. Ignore renderer defaults and deferred keys.
        if (getManager()?.trackTargetExecution && ParticleUtil.isChildrenTarget(originalTargetName)) {
            const definition = this.tmodel.childHandles[index].targets;
            for (const key in compiled.renderDefinition) {
                if (Object.hasOwn(definition, key) && !key.endsWith("$")) {
                    this.recordChildExecution(index, key);
                }
            }
        }

        return hasRuntime;
    }
    
    removeChild(index) {
        const state = this.tmodel.childRuntimeStates[index];

        if (state) {
            state.cancelled = true;
            state.loopTargets = {};

            if (!state.done) {
                this.complete(index);
            }
        }

        for (const execution of [...this.activeRenderExecutions]) {
            if (execution.index === index) {
                this.activeRenderExecutions.delete(execution);
                execution.cancelled = true;

                const resolve = execution.resolve;
                execution.resolve = undefined;
                resolve?.();

                continue;
            }

            if (execution.index > index) {
                execution.index--;
            }
        }

        this.tmodel.childRuntimePrograms.splice(index, 1);
        this.tmodel.childRuntimeStates.splice(index, 1);
        this.activeTargets.splice(index, 1);

        this.startQueue = this.startQueue
            .slice(this.startQueueIndex)
            .filter(childIndex => childIndex !== index)
            .map(childIndex => childIndex > index ? childIndex - 1 : childIndex);

        this.startQueueIndex = 0;

        this.restoredMainIndexes = this.restoredMainIndexes
            .filter(childIndex => childIndex !== index)
            .map(childIndex => childIndex > index ? childIndex - 1 : childIndex);

        this.restoredActivationSequences = this.restoredActivationSequences
            .filter(item => item.index !== index)
            .map(item => item.index > index ? { ...item, index: item.index - 1 } : item);
    
        this.restoredImperativeExecutions = this.restoredImperativeExecutions
                .filter(item => item.index !== index)
                .map(item => item.index > index ? { ...item, index: item.index - 1 } : item);    
    }
    
    hasPending(key, completionScope = "all") {
        return TargetUtil.hasPendingCompiledChildren(this, key, completionScope);
    }
    
    hasPendingAny(completionScope = "all") {
        return this.hasPending(undefined, completionScope);
    }

    isIntervalTarget(runtimeTarget) {
        return TargetParser.isIntervalTarget(runtimeTarget.target);
    }

    // Save data only. Promises, resolvers and group objects belong to the old run.
    snapshotGroupAnimations(group) {
        const tracks = this.groupAnimations.get(group);
        if (!tracks) { return this.restoredGroups?.get(group); }
        const result = [];
        for (const record of tracks.values()) {
            if (record.cancelled || !record.execution) { continue; }
            const { property, targetValue, options, cycles, cycle } = record;
            const { segmentIndex, step, steps, interval, easingName } = record.execution;
            result.push({ property, targetValue, options, cycles, cycle, segmentIndex, step, steps, interval, easingName });
        }
        return result;
    }

    prepareRestore(restoredGroups) {
        this.restoredGroups = restoredGroups;
        this.restorePending = true;

        this.restoredMainIndexes = [];
        this.restoredActivationSequences = [];
        this.restoredImperativeExecutions = [];

        for (let index = 0; index < this.tmodel.childRuntimeStates.length; index++) {
            const state = this.tmodel.childRuntimeStates[index];

            if (!state) {
                continue;
            }

            state.executions ??= {};
            state.activationCount ??= 0;
            state.targetCycles ??= {};
            state.loopTargets ??= {};
            state.mainFinished ??= false;

            const executions = Object.values(state.executions);

            const mainExecutions =
                executions.filter(execution =>
                    execution.sequenceId === "main"
                );

            if (!state.done && (state.started || mainExecutions.length)) {
                this.restoredMainIndexes.push(index);
            }

            const activationSequenceIds = [
                ...new Set(
                    executions
                        .map(execution => execution.sequenceId)
                        .filter(sequenceId =>
                            sequenceId?.startsWith("activation:")
                        )
                )
            ];

            for (const sequenceId of activationSequenceIds) {
                this.restoredActivationSequences.push({
                    index,
                    sequenceId
                });
            }

            for (const execution of executions) {
                if (execution.sequenceId?.startsWith("imperative:")) {
                    const lastPart = execution.sequenceId.split(":").pop();
                    const count = Number(lastPart);
                    if (Number.isFinite(count)) {
                        this.imperativeSequenceCount = Math.max(this.imperativeSequenceCount, count);
                    }

                    this.restoredImperativeExecutions.push({
                        index,
                        execution
                    });
                }
            }

            state.started = false;
            state.renderReady = false;
            state.startRequested = false;
        }
    }
    
    resumeRestored() {
        if (this.disposed || !this.restorePending || !this.tmodel.isVisible()) {
            return false;
        }

        this.restorePending = false;
        const groups = this.restoredGroups;
        this.restoredGroups = undefined;
        for (const [group, records] of groups ?? []) {
            if (!group.exists()) { continue; }
            for (const saved of records) {
                const { property, targetValue, options, cycles } = saved;
                this.startGroupAnimation(group, property, targetValue, options, cycles, saved)
                    .catch(error => console.error(error));
            }
        }

        const mainIndexes = this.restoredMainIndexes.splice(0);
        const activationSequences = this.restoredActivationSequences.splice(0);
        const imperativeExecutions = this.restoredImperativeExecutions.splice(0);

        for (const index of mainIndexes) {
            this.resumeMainProgram(index);
        }

        for (const { index, sequenceId } of activationSequences) {
            this.resumeActivationSequence(index, sequenceId);
        }

            for (const { index, execution } of imperativeExecutions) {
                this.resumeImperativeExecution(index, execution);
            }

        for (let index = 0; index < this.tmodel.childRuntimeStates.length; index++) {
            const state = this.tmodel.childRuntimeStates[index];

            if (!state || state.done) {
                continue;
            }

            for (const [key, active] of Object.entries(state.loopTargets || {})) {
                if (!active) {
                    continue;
                }

                const targetIndex = Number(key);
                const sequenceId = `loop:${targetIndex}`;
                const execution = state.executions?.[this.getExecutionId(sequenceId, targetIndex)];

                if (execution?.segmentReady && execution.interval > 0) {
                    execution.segmentStartTime = TUtil.now() - execution.step * execution.interval;
                    execution.pausedAt = undefined;
                }

                this.queueLoop(index, targetIndex);
            }
        }

        if (this.tmodel.pendingImperativeCompletions.size) {
            this.queueImperativeCompletion();
        }

        if (this.tmodel.pendingGpuRuntimeCompletions?.size) {
            this.queueOriginalCompletion();
        }
    }

    resumeActivationSequence(index, sequenceId) {
        if (!Number.isInteger(index) || index < 0 || typeof sequenceId !== "string") {
            return false;
        }
        const state = this.tmodel.childRuntimeStates[index];

        if (!state) {
            return false;
        }

        const executions = Object.values(state.executions || {}).filter(execution => execution.sequenceId === sequenceId);

        if (!executions.length) {
            return false;
        }

        const currentTargetIndex = Math.max(...executions.map(execution => execution.targetIndex));
        const activationId = sequenceId.startsWith("activation:") ? sequenceId.slice("activation:".length) : sequenceId;
        if (!TargetUtil.isSafeTargetKey(activationId)) {
            return false;
        }
        const activeTargets = TargetUtil.ensureChildTargetMap(this.activeTargets, index);

        const promise = Promise.all(executions.map(execution => this.resumeExecution(index, execution)))
            .then(results => {
                const currentIndex = this.tmodel.childRuntimeStates.indexOf(state);
                if (results.every(Boolean) && currentIndex >= 0) {
                    return this.continueActivatedSequence(currentIndex, currentTargetIndex + 1, sequenceId);
                }
            })  
            .catch(error => {
                console.error(error);
            })
            .finally(() => {
                TargetUtil.finishCompiledActivation(this, state, activeTargets, activationId);
            });

        activeTargets[activationId] = promise;

        return true;
    }
    
    resumeImperativeExecution(index, execution) {
        return TargetExecutor.resumeCompiledImperativeTarget(this, index, execution);
    }

    // Sequencing is owned by TargetExecutor. The runtime supplies child storage,
    // cancellation, and the low-level execution of each compiled target.
    continueActivatedSequence(index, nextTargetIndex, sequenceId) {
        return TargetExecutor.executeCompiledProgram(this, index, {
            mode: "continuation", startIndex: nextTargetIndex, sequenceId
        });
    }

    resumeMainProgram(index) {
        if (!Number.isInteger(index) || index < 0 || !Object.hasOwn(this.tmodel.childRuntimeStates, index)) {
            return;
        }
        const state = this.tmodel.childRuntimeStates[index];

        if (this.disposed || !state || state.done || state.started) {
            return;
        }

        state.started = true;

        const runningExecutions = Object.values(state.executions || {}).filter(execution => execution.sequenceId === "main");

        Promise.all(runningExecutions.map(execution => this.resumeExecution(index, execution)))
            .then(() => {
                const currentIndex = this.tmodel.childRuntimeStates.indexOf(state);
                if (currentIndex >= 0) {
                    return this.runProgram(currentIndex);
                }
            })
            .catch(error => {
                console.error(error);
            })
            .finally(() => {
                this.finishMainProgram(index, state);
            });
    }

    resumeExecution(index, execution) {
        const program = this.tmodel.childRuntimePrograms[index];
        const runtimeTarget = program?.[execution.targetIndex];

        if (!runtimeTarget) {
            return Promise.resolve();
        }

        return this.runTarget(index, runtimeTarget, execution.targetIndex, execution.sequenceId);
    }
    
    complete(index) {
        return TargetUtil.completeCompiledChild(this, index);
    }

    queueOriginalCompletion(originalTargetName) {
        if (this.disposed) {
            return;
        }

        const tmodel = this.tmodel;
        // Keep pending notifications with the model so snapshot/restore retains them.
        const pending = tmodel.pendingGpuRuntimeCompletions ??= new Set();

        if (originalTargetName !== undefined) {
            pending.add(originalTargetName);
        }

        if (!pending.size || this.originalCompletionFrame !== undefined) {
            return;
        }

        this.originalCompletionFrame = requestAnimationFrame(() => {
            this.originalCompletionFrame = undefined;

            if (this.disposed) {
                return;
            }

            const completions = tmodel.pendingGpuRuntimeCompletions;
            tmodel.pendingGpuRuntimeCompletions = new Set();

            for (const key of completions) {
                if (this.disposed) {
                    break;
                }

                TargetUtil.cleanupVisibleComplete(tmodel, key);

                if (this.disposed) {
                    break;
                }

                this.completeOriginalTarget(key);
                completions.delete(key);
            }

            // A callback can dispose this runtime before the remaining keys are checked.
            for (const key of completions) {
                tmodel.pendingGpuRuntimeCompletions.add(key);
            }

            if (!this.disposed) {
                getRunScheduler().scheduleOnlyIfEarlier(1, `gpuChildRuntimeComplete-${tmodel.oid}`);
            }
        });
    }
    
    completeOriginalTarget(originalTargetName) {
        return TargetUtil.completeCompiledOriginalTarget(this.tmodel, originalTargetName);
    }

    queueStart(index) {
        const state = this.tmodel.childRuntimeStates[index];

        if (!state || state.done || state.started) {
            return;
        }

        state.startRequested = true;
    }


    markRenderReady(indexes) {
        const originalTargetNames = new Set();

        for (const index of indexes) {
            const state = this.tmodel.childRuntimeStates[index];

            if (!state) {
                continue;
            }

            state.renderReady = true;
            originalTargetNames.add(state.originalTargetName);
        }

        this.startReady();

        const tmodel = this.tmodel;
        
        for (const originalTargetName of originalTargetNames) {
            this.completeOriginalTarget(originalTargetName);
        }
        
        if (originalTargetNames.size > 0) {
            getRunScheduler().schedule(1,`gpuChildrenRenderReady-${tmodel.oid}`);
        }
    }

    markPendingRenderReady() {
        const indexes = [];

        for (let i = 0; i < this.tmodel.childRuntimeStates.length; i++) {
            const state = this.tmodel.childRuntimeStates[i];

            if (state && !state.renderReady) {
                indexes.push(i);
            }
        }

        this.markRenderReady(indexes);
    }

    startReady() {
        if (this.disposed) {
            return;
        }
        
        const tmodel = this.tmodel;

        if (!tmodel.isVisible() || !tmodel.hasDom() || tmodel.completeLayoutEpoch !== tmodel.layoutEpoch) {
            return false;
        }

        tmodel.startInitialGpuGroupTargets?.();
        let queued = false;

        for (let index = 0; index < tmodel.childRuntimeStates.length; index++) {
            const state = tmodel.childRuntimeStates[index];

            if (!state || !state.startRequested || !state.renderReady || state.startQueued || state.started || state.done) {
                continue;
            }

            state.startQueued = true;
            this.startQueue.push(index);
            queued = true;
        }

        if (queued) {
            this.requestAnimationFrame();
        }

        return queued;
    }
    
    startQueuedPrograms() {
        const frameStart = TUtil.now();
        let count = 0;

        while (this.startQueueIndex < this.startQueue.length && count < 5000 && TUtil.now() - frameStart < 4) {
            const index = this.startQueue[this.startQueueIndex++];
            const state = this.tmodel.childRuntimeStates[index];

            if (!state) {
                continue;
            }

            state.startQueued = false;

            if (!state.startRequested || !state.renderReady || state.started || state.done) {
                continue;
            }

            state.startRequested = false;
            this.start(index);
            count++;
        }

        if (this.startQueueIndex >= this.startQueue.length) {
            this.startQueue.length = 0;
            this.startQueueIndex = 0;
        }
    }

    start(index) {
        if (this.disposed || !Number.isInteger(index) || index < 0 || !Object.hasOwn(this.tmodel.childRuntimeStates, index)) {
            return;
        }
                
        const state = this.tmodel.childRuntimeStates[index];
        const program = this.tmodel.childRuntimePrograms[index];

        if (!state || !program?.length || state.started || state.done) {
            return;
        }

        state.started = true;
        state.nextTargetIndex = 0;

        Promise.resolve(this.runProgram(index))
            .catch(error => {
                console.error(error);
            })
            .finally(() => {
                this.finishMainProgram(index, state);
            });
    }

    runProgram(index) {
        return TargetExecutor.executeCompiledProgram(this, index, {
            mode: "main", sequenceId: "main"
        });
    }

    // TargetExecutor owns per-target cycles, loop transitions, and ownership.
    // The runtime still performs the actual wait / GPU property execution.
    runTarget(index, runtimeTarget, targetIndex, sequenceId = "main", owner) {
        return TargetExecutor.executeCompiledTarget(
            this, index, runtimeTarget, targetIndex, sequenceId, owner
        );
    }

    isTargetUpdating(index, key, sequenceId, targetIndex) {
        const state = this.tmodel.childRuntimeStates[index];
        const property = ParticleUtil.getTargetName(key);
        const owner = this.propertyOwners.get(state)?.get(property);

        if (owner &&
            !(owner.sequenceId === sequenceId &&
              owner.targetIndex === targetIndex)) {
            return true;
        }

        return Object.values(state?.executions || {}).some(execution =>
            !execution.cancelled &&
            execution.targetName === property &&
            !(execution.sequenceId === sequenceId &&
              execution.targetIndex === targetIndex)
        );
    }

    blockLoop(index, targetIndex) {
        const state = this.tmodel.childRuntimeStates[index];

        if (!state) {
            return;
        }

        (state.blockedLoops ??= {})[targetIndex] = true;
    }

    queueBlockedLoops(index, key) {
        const state = this.tmodel.childRuntimeStates[index];
        const program = this.tmodel.childRuntimePrograms[index];

        if (!state || !program || state.cancelled || this.disposed ||
            this.isTargetUpdating(index, key)) {
            return;
        }

        const running = this.runningLoops.get(state);

        for (const id of Object.keys(state.blockedLoops || {})) {
            const targetIndex = Number(id);

            if (program[targetIndex]?.targetName !== key ||
                !state.loopTargets?.[targetIndex] ||
                running?.has(targetIndex)) {
                continue;
            }

            delete state.blockedLoops[id];
            this.queueLoop(index, targetIndex);
        }
    }

    cancelChildAnimation(child, mode) {
        if (this.disposed || !child.exists()) { return false; }

        // Snapshot this child's records only. A final value callback may start
        // another animation, remove a sibling or even remove this child.
        const groups = this.groupAnimations.get(child);
        const state = this.tmodel.childRuntimeStates[child.index];
        const executions = child.isGpuGroup
            ? Array.from(groups?.values() ?? [], record => record.execution)
            : Object.values(state?.executions ?? {});
        let changed = false;
        for (const execution of executions) {
            if (!this.activeRenderExecutions.has(execution) || !child.exists()) { continue; }
            changed = true;
            const key = execution.targetName;
            if (mode === "resume") {
                // GPU values already reflect the last painted step. Rebase the
                // clock from that step on the next tick, preserving easing.
                execution.segmentStartTime = 0;
                execution.pausedAt = undefined;
                this.requestAnimationFrame();
            } else if (mode === "finish") {
                this.activeRenderExecutions.delete(execution);
                const owner = child.isGpuGroup ? groups.get(key) : this.propertyOwners.get(state)?.get(key);
                if (owner) { owner.finished = true; }
                execution.segmentIndex = execution.values.length - 2;
                execution.step = execution.steps;
                const resolve = execution.resolve;
                execution.resolve = undefined;
                try {
                    const updated = this.setExecutionValue(child.index, execution, execution.values.at(-1));
                    if (updated && execution.kind === "render") {
                        if (ParticleUtil.affectsChildFlowLayout(key)) { this.tmodel.invalidateLayout(); }
                        this.tmodel.requestParticleRender();
                    }
                } finally {
                    // Use the normal completion path, including imperative waiters.
                    resolve?.();
                }
            } else if (child.isGpuGroup) {
                this.cancelGroupTarget(child, key);
            } else {
                this.cancelPropertyExecutions(child.index, key);
                if (!execution.imperativeKey) {
                    delete state.loopTargets?.[execution.targetIndex];
                    delete state.blockedLoops?.[execution.targetIndex];
                }
            }
        }
        return changed;
    }

    cancelPropertyExecutions(index, key, sequenceId, targetIndex) {
        const state = this.tmodel.childRuntimeStates[index];
        const child = this.tmodel.childHandles[index];
        const program = this.tmodel.childRuntimePrograms[index];

        if (!state || !child) {
            return;
        }

        const property = ParticleUtil.getTargetName(key);
        const owners = this.propertyOwners.get(state);
        const previous = owners?.get(property);

        const rememberLoop = (previousSequence, previousIndex) => {
            if (previousSequence?.startsWith("imperative:")) {
                return;
            }

            const target = program?.[previousIndex];

            if (target?.targetName === property &&
                this.isTargetInLoop(target, child)) {
                state.loopTargets ??= {};
                state.loopTargets[previousIndex] = true;

                this.blockLoop(index, previousIndex);
            }
        };

        if (previous &&
            !(previous.sequenceId === sequenceId &&
              previous.targetIndex === targetIndex)) {
            rememberLoop(previous.sequenceId, previous.targetIndex);
            owners.delete(property);
        }

        // Preserve previously queued loops.
        for (const [id, pending] of Object.entries(state.loopTargets || {})) {
            if (pending && program?.[Number(id)]?.targetName === property) {
                this.blockLoop(index, Number(id));
            }
        }

        // Cancel every previous execution of the same property.
        for (const [id, execution] of Object.entries(state.executions || {})) {
            if (execution.cancelled ||
                execution.targetName !== property ||
                (execution.sequenceId === sequenceId &&
                 execution.targetIndex === targetIndex)) {
                continue;
            }

            rememberLoop(execution.sequenceId, execution.targetIndex);

            execution.cancelled = true;
            execution.cancelWait?.();
            execution.cancelWait = undefined;
            this.activeRenderExecutions.delete(execution);
            delete state.executions[id];

            const resolve = execution.resolve;
            execution.resolve = undefined;
            resolve?.();
        }
    }

    queueLoop(index, targetIndex) {
        const state = this.tmodel.childRuntimeStates[index];

        if (this.disposed || !state || state.cancelled) {
            return;
        }

        state.loopTargets ??= {};
        state.loopTargets[targetIndex] = true;

        const targetName =
            this.tmodel.childRuntimePrograms[index]?.[targetIndex]?.targetName;

        if (targetName && this.isTargetUpdating(index, targetName)) {
            this.blockLoop(index, targetIndex);
            return;
        }

        let queued = this.queuedLoops.get(state);

        if (!queued) {
            queued = new Set();
            this.queuedLoops.set(state, queued);
        }

        if (queued.has(targetIndex)) {
            return;
        }

        queued.add(targetIndex);
        this.loopQueue.push({ state, targetIndex });
        this.requestAnimationFrame();
    }

    startQueuedLoops() {
        const queue = this.loopQueue.splice(0);

        for (const { state, targetIndex } of queue) {
            this.queuedLoops.get(state)?.delete(targetIndex);

            const index = this.tmodel.childRuntimeStates.indexOf(state);

            if (this.disposed || index < 0 || state.cancelled ||
                !state.loopTargets?.[targetIndex]) {
                continue;
            }

            const runtimeTarget =
                this.tmodel.childRuntimePrograms[index]?.[targetIndex];

            if (!runtimeTarget) {
                delete state.loopTargets[targetIndex];
                this.completeIfReady(index);
                continue;
            }

            let running = this.runningLoops.get(state);

            if (!running) {
                running = new Set();
                this.runningLoops.set(state, running);
            }

            if (running.has(targetIndex) ||
                this.isTargetUpdating(index, runtimeTarget.targetName)) {
                this.blockLoop(index, targetIndex);
                continue;
            }

            running.add(targetIndex);

            this.runTarget(index, runtimeTarget, targetIndex, `loop:${targetIndex}`)
                .catch(error => {
                    console.error(error);
                    delete state.loopTargets[targetIndex];

                    const currentIndex =
                        this.tmodel.childRuntimeStates.indexOf(state);

                    if (currentIndex >= 0) {
                        this.completeIfReady(currentIndex);
                    }
                })
                .finally(() => {
                    running.delete(targetIndex);

                    const currentIndex =
                        this.tmodel.childRuntimeStates.indexOf(state);

                    if (currentIndex >= 0) {
                        this.queueBlockedLoops(
                            currentIndex,
                            runtimeTarget.targetName
                        );
                    }
                });
        }
    }

    // Capture synchronous setTarget calls in both value and onComplete.
    // Restore the outer context before awaiting any of their animations.
    invokeChildFunction(child, target, fn) {
        const actions = target.completionScope === "none" ? undefined : { pending: [] };
        const previousActions = this.currentFunctionActions;
        this.currentFunctionActions = actions;
        try {
            return { value: fn.call(child), pending: actions?.pending };
        } finally {
            this.currentFunctionActions = previousActions;
        }
    }

    async runRuntimeTarget(index, runtimeTarget, targetIndex, sequenceId = "main", isCancelled) {
        if (isCancelled()) {
            return;
        }
        const child = this.tmodel.childHandles[index];
        const target = runtimeTarget.target;
        const targetName = runtimeTarget.targetName;
        const source = !runtimeTarget.imperativeKey && this.recordChildExecution(index, runtimeTarget.key);

        let execution = this.getExecution(index, sequenceId, targetIndex);

        if (!execution) {
            let value = target.value;

            if (typeof value === "function") {
                const call = this.invokeChildFunction(child, target, value);
                value = call.value;
                if (value?.then) {
                    value = await value;
                }

                // Only implicit setTarget() work is optional. Explicit promises still block.
                if (call.pending?.length) {
                    await Promise.all(call.pending);
                }

                if (isCancelled()) {
                    return;
                }
            }

            if (isCancelled() || !TUtil.isDefined(value)) {
                return;
            }

            const isValueList = Array.isArray(value);
            const currentValue = child.actualValues[targetName];
            const values = isValueList ? value : [TUtil.isDefined(currentValue) ? currentValue : value, value];

            if (values.length < 2) {
                if (values.length) {
                    child.actualValues[targetName] = values[0];
                }

                return;
            }

            execution = {
                sequenceId,
                targetIndex,
                kind: "runtime",
                targetName,
                imperativeKey: runtimeTarget.imperativeKey,
                values,
                isValueList,
                pauseOn: target.pauseOn,
                segmentIndex: 0,
                segmentReady: false,
                step: 0,
                segmentStartTime: 0,
                waiting: false,
                startTime: 0,

                imperativeTarget: sequenceId.startsWith("imperative:") ? {
                    targetName: runtimeTarget.targetName,
                    imperativeKey: runtimeTarget.imperativeKey,
                    renderable: runtimeTarget.renderable,
                    originalTargetName: runtimeTarget.originalTargetName,
                    originalTargetIsParent:
                        runtimeTarget.originalTargetIsParent,
                    target: { ...runtimeTarget.target }
                } : undefined
            };

            this.setExecution(child.index, sequenceId, targetIndex, execution);
        }

        while (execution.segmentIndex < execution.values.length - 1) {
            if (execution.cancelled || isCancelled()) {
                return;
            }

            if (!execution.segmentReady) {
                getTargetManager().prepareParticleSegment(this, execution, runtimeTarget, child);
            }

            if (execution.cancelled || isCancelled()) {
                return;
            }

            await this.animateExecution(child.index, execution, source);

            if (execution.cancelled || isCancelled()) {
                return;
            }

            execution.segmentIndex++;
            execution.segmentReady = false;
            execution.step = 0;
            execution.segmentStartTime = 0;
            execution.waiting = false;
            execution.startTime = 0;
        }

        this.clearExecution(child.index, sequenceId, targetIndex);
    }

    getExecutionId(sequenceId, targetIndex) {
        return `${sequenceId}:${targetIndex}`;
    }

    getExecution(index, sequenceId, targetIndex) {
        const state = this.tmodel.childRuntimeStates[index];

        return state?.executions?.[this.getExecutionId(sequenceId, targetIndex)];
    }

    setExecution(index, sequenceId, targetIndex, execution) {
        const state = this.tmodel.childRuntimeStates[index];

        if (!state) {
            return;
        }

        state.executions ??= {};
        state.executions[this.getExecutionId(sequenceId, targetIndex)] = execution;
    }

    clearExecution(index, sequenceId, targetIndex) {
        const state = this.tmodel.childRuntimeStates[index];

        if (!state?.executions) {
            return;
        }

        delete state.executions[this.getExecutionId(sequenceId, targetIndex)];
    }

    async runIntervalTarget(index, runtimeTarget, targetIndex, sequenceId, isCancelled) {
        const child = this.tmodel.childHandles[index];
        if (!runtimeTarget.imperativeKey) { this.recordChildExecution(index, runtimeTarget.key); }
        let execution = this.getExecution(index, sequenceId, targetIndex);

        if (!execution) {
            execution = {
                sequenceId,
                targetIndex,
                kind: "interval",
                targetName: runtimeTarget.targetName,
                interval: Math.max(0, Number(this.resolveOption(runtimeTarget.target.interval, child)) || 0),
                waiting: false,
                startTime: 0
            };

            this.setExecution(child.index, sequenceId, targetIndex, execution);
        }

        await Promise.race([
            this.waitForExecution(execution),
            new Promise(resolve => {
                execution.cancelWait = resolve;
            })
        ]);

        execution.cancelWait = undefined;

        if (isCancelled() || execution.cancelled) {
            return;
        }        

        this.clearExecution(child.index, sequenceId, targetIndex);
    }

    async waitForExecution(execution) {
        let delay = execution.interval;

        if (execution.waiting && execution.startTime > 0) {
            delay = Math.max(0, execution.interval - (TUtil.now() - execution.startTime));
        } else {
            execution.waiting = true;
            execution.startTime = TUtil.now();
        }

        if (delay > 0) {
            await this.wait(delay);
        }

        execution.waiting = false;
        execution.startTime = 0;
    }
    
    resolveInitialTargets() {
        const tmodel = this.tmodel;
        let changed = false;
        let flowLayoutChanged = false;

        for (let index = 0; index < tmodel.childRuntimePrograms.length; index++) {
            const program = tmodel.childRuntimePrograms[index];
            const child = tmodel.childHandles[index];

            if (!program || !child) {
                continue;
            }

            for (const runtimeTarget of program) {
                if (child.targetValues[`${runtimeTarget.targetName}+`]?.isImperative === true) {
                    continue;
                }

                const isLayoutTarget = runtimeTarget.requiresRuntime === false && ParticleUtil.affectsChildLayout(runtimeTarget.targetName);

                if (!isLayoutTarget && !runtimeTarget.requiresInitialResolution) {
                    continue;
                }

                const resolved = ParticleUtil.resolveValue(runtimeTarget.target, child);
                const value = TargetParser.isTargetSpecObject(resolved) ? resolved.value : resolved;
                const initialValue = Array.isArray(value) ? value[0] : value;

                const changedValue = tmodel.getChildValue(index, runtimeTarget.targetName) !== initialValue;
                if (runtimeTarget.requiresInitialResolution || changedValue) {
                    this.recordChildExecution(index, runtimeTarget.key);
                }
                if (runtimeTarget.requiresInitialResolution) {
                    runtimeTarget.requiresInitialResolution = false;
                    runtimeTarget.initialResolvedValue = value;
                }

                if (!changedValue) {
                    continue;
                }

                if (!tmodel.setChildValue(index, runtimeTarget.targetName, initialValue, false)) {
                    continue;
                }

                if (ParticleUtil.affectsChildFlowLayout(runtimeTarget.targetName)) {
                    flowLayoutChanged = true;
                }
                changed = true;
            }
        }

        if (flowLayoutChanged) {
            tmodel.invalidateLayout();
        }

        return changed;
    }

    isFragmentTransform(child, property) {
        const model = this.tmodel;
        return model.explodeChildrenState?.renderer === 'gpu' &&
            child.parent === model && child.targets?.isInFlow === false &&
            TargetParser.isExplodeChildrenTarget(model.childRuntimeStates[child.index]?.originalTargetName) &&
            (property === 'x' || property === 'y' || property === 'scale' || property === 'opacity');
    }

    async runRenderTarget(index, runtimeTarget, targetIndex, sequenceId, isCancelled) {
        if (isCancelled()) {
            return;
        }
        const tmodel = this.tmodel;
        const child = tmodel.childHandles[index];
        const target = runtimeTarget.target;
        const targetName = runtimeTarget.targetName;
        const source = !runtimeTarget.imperativeKey && this.recordChildExecution(index, runtimeTarget.key);

        let execution = this.getExecution(index, sequenceId, targetIndex);

        if (!execution) {
            let value;

            if (sequenceId === "main" && TUtil.hasProperty(runtimeTarget, "initialResolvedValue")) {
                value = runtimeTarget.initialResolvedValue;
                delete runtimeTarget.initialResolvedValue;
            } else {
                value = target.value;

                if (typeof value === "function") {
                    value = value.call(child);
                }
            }

            const isValueList = Array.isArray(value);
            if (isCancelled()) {
                return;
            }
            const values = isValueList ? value : [tmodel.getChildValue(index, targetName), value];

            execution = {
                sequenceId,
                targetIndex,
                kind: "render",
                targetName,
                imperativeKey: runtimeTarget.imperativeKey,
                // A parent-driven list uses the same GPU redraw clock as a scalar.
                // Keep the normal list executor for segment timing and callbacks.
                fragmentTransform: runtimeTarget.originalTargetIsParent === true &&
                    !!runtimeTarget.imperativeKey && this.isFragmentTransform(child, targetName),
                values,
                isValueList,
                pauseOn: target.pauseOn,
                segmentIndex: 0,
                segmentReady: false,
                step: 0,
                segmentStartTime: 0,
                waiting: false,
                startTime: 0,

                imperativeTarget: sequenceId.startsWith("imperative:") ? {
                    targetName: runtimeTarget.targetName,
                    imperativeKey: runtimeTarget.imperativeKey,
                    renderable: runtimeTarget.renderable,
                    originalTargetName: runtimeTarget.originalTargetName,
                    originalTargetIsParent: runtimeTarget.originalTargetIsParent,
                    target: { ...runtimeTarget.target }
                }: undefined
            };
                        
            this.setExecution(child.index, sequenceId, targetIndex, execution);
        }

        while (execution.segmentIndex < execution.values.length - 1) {
            if (isCancelled() || execution.cancelled) {
                return;
            }

            if (!execution.segmentReady) {
                getTargetManager().prepareParticleSegment(this, execution, runtimeTarget, child);
            }

            if (isCancelled() || execution.cancelled) {
                return;
            }

            await this.animateExecution(child.index, execution, source);

            if (isCancelled() || execution.cancelled) {
                return;
            }

            execution.segmentIndex++;
            execution.segmentReady = false;
            execution.step = 0;
            execution.segmentStartTime = 0;
            execution.waiting = false;
            execution.startTime = 0;
        }

        this.clearExecution(child.index, sequenceId, targetIndex);
    }

    isTargetInLoop(runtimeTarget, child) {
        return TargetExecutor.isCompiledTargetInLoop(runtimeTarget, child);
    }

    getTargetCycles(runtimeTarget, child, cycle) {
        return TargetExecutor.getCompiledTargetCycles(runtimeTarget, child, cycle);
    }

    completeIfReady(index) {
        return TargetUtil.completeCompiledChildIfReady(this, index);
    }
    
    resolveOption(value, child, segmentIndex = 0) {
        if (typeof value === "function") {
            return value.call(child, segmentIndex);
        }

        if (Array.isArray(value)) {
            return value.length ? value[segmentIndex % value.length] : undefined;
        }

        return value;
    }

    animateExecution(index, execution, source) {
        if (execution.steps <= 0) {
            // TargetManager owns interpolation/snap; ParticleRuntime only
            // waits for the target's completion and sequences its program.
            getTargetManager().snapParticleSegment(this, index, execution);
            return Promise.resolve();
        }
        
        return new Promise(resolve => {
            execution.index = index;
            execution.resolve = resolve;
            if (source) { this.trackChildAnimation(execution, source); }

            this.activeRenderExecutions.add(execution);
            this.requestAnimationFrame();
        });
    }
    
    setExecutionValue(index, execution, value) {
        if (execution.kind === 'group') {
            const group = execution.group;
            if (!group?.exists() || group.val(execution.targetName) === value) {
                return false;
            }

            group.val(execution.targetName, value);
            return true;
        }

        const child = this.tmodel.childHandles[index];
        if (!child) { return false; }
        const previous = child.actualValues[execution.targetName];

        if (execution.kind === "render") {
            const changed = this.tmodel.setChildValue(
                index,
                execution.targetName,
                value,
                false
            );

            if (changed && !execution.imperativeKey) {
                this.notifyChildChange(child, execution, value, previous);
            }
            if (changed && execution.imperativeKey) {
                TargetUtil.notifyCompiledImperativeUpdate(child, execution.imperativeKey, execution.targetName);

                // Out-of-flow explosion transforms redraw on the GPU clock.
                // A completion-only chain needs its next layout at the end.
                if (execution.fragmentTransform) {
                    const source = this.tmodel.targets[execution.imperativeTarget.originalTargetName];
                    const next = source?.activateNextTarget;
                    if (source && !source.onUpdate && (!next || next.endsWith('$$'))) {
                        return changed;
                    }
                }

                // One layout wake covers all synchronous writes, including
                // zero-step assignments. Keep the individual update callbacks.
                if (!this.stepWakeQueued) {
                    this.stepWakeQueued = true;
                    queueMicrotask(() => {
                        this.stepWakeQueued = false;
                        if (!this.disposed) {
                            getRunScheduler().scheduleOnlyIfEarlier(1, `gpuImperativeStep-${this.tmodel.oid}`);
                        }
                    });
                }
            }

            return changed;
        }

        if (previous === value) { return false; }
        child.actualValues[execution.targetName] = value;
        if (!execution.imperativeKey) {
            this.notifyChildChange(child, execution, value, previous);
        }
        return true;
    }

    prepareChildCallback(child, entry) {
        child.key = entry.key;
        child.value = child.actualValues[entry.targetName];
        child.prevTargetValue = entry.previousTargetName === undefined
            ? undefined : child.actualValues[entry.previousTargetName];
    }

    notifyChildChange(child, execution, value, previous) {
        const { targetName, targetIndex, sequenceId } = execution;
        const entry = this.tmodel.childRuntimePrograms[child.index]?.[targetIndex];
        if (!entry) { return; }
        const target = entry.target;
        if (typeof target.onValueChange !== "function" && typeof target.onUpdate !== "function" &&
                !entry.hasReactiveFollower) { return; }

        const state = this.tmodel.childRuntimeStates[child.index];
        const owners = this.propertyOwners.get(state);
        const owner = owners?.get(targetName);
        if (!owner || owner.sequenceId !== sequenceId || owner.targetIndex !== targetIndex) { return; }

        if (typeof target.onValueChange === "function" && !TUtil.areEqual(value, previous, target.deepEquality)) {
            const cycle = state.targetCycles[this.getExecutionId(sequenceId, targetIndex)] ?? 0;
            this.prepareChildCallback(child, entry);
            target.onValueChange.call(child, value, previous, cycle);
            if (!child.exists() || owners.get(targetName) !== owner) { return; }
        }
        if (owner.react) {
            owner.react();
        } else if (typeof target.onUpdate === "function") {
            this.prepareChildCallback(child, entry);
            target.onUpdate.call(child, child, targetName);
        }
    }
    
    requestAnimationFrame() {
        if (this.disposed || this.visibilityPaused || !this.tmodel.isVisible() || this.animationFrameRequested) {
            return;
        }

        this.animationFrameRequested = true;

        this.animationFrameId = requestAnimationFrame(() => {
            this.animationFrameId = undefined;
            this.animationFrameRequested = false;

            if (!this.disposed) {
                this.updateRenderExecutions();
            }
        });
    }
    
    finishMainProgram(index, state) {
        return TargetUtil.finishCompiledMainProgram(this, index, state);
    }

    updateRenderExecutions() {
        if (this.disposed) {
            return;
        }

        if (!this.tmodel.isVisible()) {
            this.pauseForVisibility();
            return;
        }

        // Preserve lightweight-program scheduling here. TargetManager owns
        // animation steps, easing, value writes, completion, and redraws.
        this.startQueuedPrograms();
        this.startQueuedLoops();
        getTargetManager().advanceParticleAnimations(this);

        if (this.startQueueIndex < this.startQueue.length ||
                this.loopQueue.length || this.activeRenderExecutions.size) {
            this.requestAnimationFrame();
        }
    }

    wait(interval) {
        if (this.disposed) {
            return Promise.resolve();
        }

        const delay = Math.max(0, Number(interval) || 0);

        if (delay === 0) {
            return Promise.resolve();
        }

        const deadline = Math.ceil((TUtil.now() + delay) / 4) * 4;

        this.waitBuckets ??= new Map();

        let bucket = this.waitBuckets.get(deadline);

        if (!bucket) {
            bucket = {};

            bucket.promise = new Promise(resolve => {
                bucket.resolve = resolve;

                bucket.timeoutId = setTimeout(() => {
                    this.waitBuckets.delete(deadline);
                    resolve();
                }, Math.max(0, deadline - TUtil.now()));
            });

            this.waitBuckets.set(deadline, bucket);
        }

        return bucket.promise;
    }

    findTargetIndex(index, key) {
        const program = this.tmodel.childRuntimePrograms[index];

        if (!program) {
            return -1;
        }

        const cleanKey = ParticleUtil.getTargetName(key);
        const exactIndex = program.findIndex(target => target.requiresRuntime !== false && target.key === key);

        if (exactIndex >= 0) {
            return exactIndex;
        }

        return program.findIndex(target => target.requiresRuntime !== false && target.targetName === cleanKey && target.mode === "immediate");
    }
    
    runActivatedSequence(index, startIndex, sequenceId) {
        return TargetExecutor.executeCompiledProgram(this, index, {
            mode: "activation", startIndex, sequenceId
        });
    }

    // Logical GPU groups have no childHandles index. Their animation state still
    // uses the shared TargetManager interpolation clock, like GPU leaf targets.
    setGroupTarget(group, key, rawTarget, steps, interval, easing, originalTargetName, originalTModel) {
        if (this.disposed || !group?.exists() || !group.isGpuGroup) {
            return Promise.resolve(false);
        }

        const property = ParticleUtil.getTargetName(key);
        const previousValue = group.val(property);
        const initialValue = previousValue ?? (
            property === 'scale' || property === 'opacity' ? 1 :
            property === 'x' ? group.getX() :
            property === 'y' ? group.getY() :
            property === 'rotate' ? 0 :
            property === 'width' ? group.getWidth() :
            property === 'height' ? group.getHeight() : undefined
        );

        const isList = TargetParser.isListTarget(rawTarget);
        const specification = isList ? rawTarget : TargetParser.isTargetSpecObject(rawTarget) ? rawTarget : { value: rawTarget };
        let value = isList ? rawTarget.list : specification.value;

        if (typeof value === 'function') {
            value = value.call(group);
        }

        const innerList = TargetParser.isListTarget(value) ? value : undefined;
        const listOptions = isList ? rawTarget : innerList;
        if (listOptions) {
            value = listOptions.list;
        }

        const hasOwnAnimationOptions = [specification.steps, specification.interval, specification.easing, specification.cycles]
            .some(item => item !== undefined);
        let parsedSteps = specification.steps ?? listOptions?.steps ?? steps ?? 0;
        let parsedInterval = specification.interval ?? listOptions?.interval ?? interval;
        const parsedEasing = specification.easing ?? listOptions?.easing ?? easing;
        let values;

        if (Array.isArray(value) && (listOptions || hasOwnAnimationOptions)) {
            values = value;
        } else if (Array.isArray(value)) {
            // TargetJS shorthand [value, steps], rather than an animation list.
            parsedSteps = value[1] ?? parsedSteps;
            parsedInterval = value[2] ?? parsedInterval;
            values = [initialValue ?? value[0], value[0]];
        } else {
            values = [initialValue ?? value, value];
        }

        this.cancelGroupTarget(group, property);

        const lastValue = values.at(-1);
        const hasAnimationSteps = typeof parsedSteps === 'function' ||
            (Array.isArray(parsedSteps) ? parsedSteps.some(step => Number(step) > 0) : Number(parsedSteps) > 0);

        const writes = getManager()?.immediateGroupWrites;
        if (values.length < 2 || !hasAnimationSteps || !values.every(item => typeof item === 'number' && Number.isFinite(item))) {
            if (values.length) {
                group.val(property, lastValue);
                if (writes && originalTargetName && originalTModel) {
                    this.recordImmediateGroupWrite(writes, group, property, originalTargetName, originalTModel);
                }
            }
            return Promise.resolve(true);
        }

        writes?.get(group)?.delete(property);
        group.val(property, values[0]);

        const targetValue = {
            isImperative: true, originalTargetName, originalTModel, executionFlag: true,
            status: 'updating', value: values, steps: parsedSteps, interval: parsedInterval ?? 8, easing: parsedEasing
        };
        // Initial group targets use the same '+' storage as setTarget().
        // Keep the original source key only for the group's own definition.
        if (!originalTargetName && group.targets?.[key] === rawTarget) {
            targetValue.declarationKey = key;
        }
        const options = {
            steps: parsedSteps, interval: parsedInterval, easing: parsedEasing,
            pauseOn: specification.pauseOn ?? listOptions?.pauseOn
        };

        const loop = specification.loop === true || listOptions?.loop === true;
        const rawCycles = typeof specification.cycles === 'function' ? specification.cycles.call(group, 0) : specification.cycles ?? listOptions?.cycles;
        const cycles = loop || rawCycles === Infinity ? Infinity : Math.max(1, Math.floor(Number(rawCycles) || 1));

        return this.startGroupAnimation(group, property, targetValue, options, cycles);
    }

    startGroupAnimation(group, property, targetValue, options, cycles, saved) {
        const targetKey = `${property}+`;
        const { originalTModel, originalTargetName, value: values } = targetValue;
        group.targetValues[targetKey] = targetValue;
        group.addToUpdatingTargets(targetKey);

        const record = { group, property, targetKey, targetValue, options, cycles, cancelled: false, execution: undefined };
        const tracks = this.groupAnimations.get(group) ?? new Map();
        this.groupAnimations.set(group, tracks);
        tracks.set(property, record);
        this.recordGroupExecution(record);

        const promise = (async () => {
            for (let cycle = saved?.cycle ?? 0; cycle < cycles; cycle++) {
                if (record.cancelled || this.disposed || !group.exists()) {
                    return false;
                }

                record.cycle = cycle;
                if (cycle > 0 && !saved) {
                    group.val(property, values[0]);
                }

                for (let segmentIndex = saved?.segmentIndex ?? 0; segmentIndex < values.length - 1; segmentIndex++) {
                    if (record.cancelled || this.disposed || !group.exists()) {
                        return false;
                    }

                    const execution = {
                        kind: 'group', group, targetName: property, values,
                        from: values[segmentIndex], to: values[segmentIndex + 1], segmentIndex,
                        step: 0, segmentStartTime: 0, pauseOn: options.pauseOn
                    };
                    if (saved) {
                        // Reuse resolved options and the original endpoints to preserve
                        // easing. The clock starts here, excluding time since capture.
                        const { step, steps, interval, easingName } = saved;
                        saved = undefined;
                        if (step >= steps) { continue; }
                        Object.assign(execution, { step, steps, interval, easingName, segmentReady: true });
                        if (!execution.pauseOn && group.isVisible()) {
                            execution.segmentStartTime = TUtil.now() - step * interval;
                        }
                    } else {
                        getTargetManager().prepareParticleSegment(this, execution, { target: options }, group);
                    }
                    record.execution = execution;
                    await this.animateExecution(-1, execution);
                    if (record.finished) { return !record.cancelled && !this.disposed && group.exists(); }
                }
            }

            return !record.cancelled && !this.disposed && group.exists();
        })().then(completed => {
            const currentTracks = this.groupAnimations.get(group);
            if (currentTracks?.get(property) !== record) {
                return false;
            }

            currentTracks.delete(property);
            if (!currentTracks.size) {
                this.groupAnimations.delete(group);
            }

            targetValue.status = completed ? 'done' : 'cancelled';
            group.removeFromUpdatingTargets(targetKey);
            if (completed && originalTModel && originalTargetName) {
                this.queueImperativeCompletion(originalTModel, originalTargetName);
            }
            return completed;
        });

        if (originalTModel && originalTargetName) {
            if (this.currentFunctionActions) {
                this.currentFunctionActions.pending.push(promise);
            } else {
                promise.catch(error => console.error(error));
            }
        }
        return promise;
    }

    cancelGroupTarget(group, key) {
        const pending = this.restoredGroups?.get(group);
        if (pending) {
            const keep = pending.filter(item => item.property !== ParticleUtil.getTargetName(key));
            if (keep.length) { this.restoredGroups.set(group, keep); }
            else { this.restoredGroups.delete(group); }
        }
        const tracks = this.groupAnimations.get(group);
        const record = tracks?.get(ParticleUtil.getTargetName(key));
        if (!record) {
            return;
        }

        tracks.delete(record.property);
        if (!tracks.size) {
            this.groupAnimations.delete(group);
        }

        record.cancelled = true;
        record.targetValue.status = 'cancelled';
        group.removeFromUpdatingTargets(record.targetKey);

        if (record.execution) {
            record.execution.cancelled = true;
            this.activeRenderExecutions.delete(record.execution);
            const resolve = record.execution.resolve;
            record.execution.resolve = undefined;
            resolve?.();
        }
    }

    cancelGroupTargets(group) {
        this.restoredGroups?.delete(group);
        for (const key of [...(this.groupAnimations.get(group)?.keys() ?? [])]) {
            this.cancelGroupTarget(group, key);
        }
    }

    // A parent $$ batch does not await a promise per property. For a single
    // numeric segment, register directly on the normal TargetManager clock.
    // The full executor still handles sequences, overrides and function actions.
    tryStartScalar(index, property, spec, sourceKey, batchId) {
        const model = this.tmodel;
        const child = model.childHandles[index];
        const state = model.childRuntimeStates[index];
        if (this.disposed || this.currentFunctionActions || !state?.done || state.cancelled ||
            !child?.exists() || !ParticleUtil.isGpuTarget(property) ||
            !Number.isFinite(spec?.value) || spec.list !== undefined ||
            !Number.isFinite(spec.steps ?? 0) || !Number.isFinite(spec.interval ?? 0) ||
            spec.cycles !== undefined ||
            spec.loop !== undefined || spec.pauseOn !== undefined ||
            typeof spec.easing === 'function' || Array.isArray(spec.easing) ||
            this.isTargetUpdating(index, property)) {
            return false;
        }

        const from = model.getChildValue(index, property) ??
            (property === 'scale' || property === 'opacity' ? 1 : undefined);
        if (!Number.isFinite(from)) { return false; }

        const imperativeKey = property + '+';
        // setChildTarget has already copied the scalar spec and filled in
        // positional defaults. There is no list or cycle to normalize.
        const owner = TargetExecutor.registerCompiledImperativeValue(child, imperativeKey, spec, sourceKey, model);
        if (!state.mainFinished) {
            (state.overriddenMainTargets ??= {})[property] = true;
        }
        const sequenceId = `imperative:batch:${imperativeKey}:${batchId}`;
        const imperativeTarget = {
            targetName: property, imperativeKey, renderable: true,
            originalTargetName: sourceKey, originalTargetIsParent: true, target: spec
        };
        const fragmentTransform = this.isFragmentTransform(child, property);
        const execution = {
            index, sequenceId, targetIndex: 0, kind: 'render', targetName: property,
            imperativeKey, imperativeTarget, fragmentTransform, values: [from, spec.value], isValueList: false,
            segmentIndex: 0, step: 0, segmentStartTime: 0
        };
        const manager = getTargetManager();
        manager.prepareParticleSegment(this, execution, imperativeTarget, child);
        if (!execution.steps) {
            manager.snapParticleSegment(this, index, execution);
            // The write is immediate. As with the normal executor, keep the
            // owner pending until the parent has finished issuing its batch.
            queueMicrotask(() => TargetUtil.finalizeCompiledImperative(
                this, child, imperativeKey, owner, !state.cancelled && child.exists()
            ));
            return true;
        }

        // Keep the ordinary execution record for cancellation and restore.
        // The child's live index may change if an earlier sibling is removed.
        this.setExecution(index, sequenceId, 0, execution);
        execution.resolve = () => {
            if (this.disposed) { return; }
            this.clearExecution(child.index, sequenceId, 0);
            const completed = !execution.cancelled && !state.cancelled && child.exists();
            TargetUtil.finalizeCompiledImperative(this, child, imperativeKey, owner, completed);
            if (state.blockedLoops) { this.queueBlockedLoops(child.index, property); }
        };
        this.activeRenderExecutions.add(execution);
        if (!this.animationFrameRequested) { this.requestAnimationFrame(); }
        return true;
    }

    setImperativeTarget(index, key, rawTarget, steps, interval, easing, originalTargetName, originalTModel) {
        return TargetExecutor.executeCompiledImperativeTarget(
            this, index, key, rawTarget, steps, interval, easing,
            originalTargetName, originalTModel,
            { renderable: ParticleUtil.isGpuTarget(key) }
        );
    }

    queueImperativeCompletion(originalTModel, originalTargetName) {
        const pending = this.tmodel.pendingImperativeCompletions;

        if (originalTModel && originalTargetName) {
            let targets = pending.get(originalTModel);

            if (!targets) {
                targets = new Set();
                pending.set(originalTModel, targets);
            }

            targets.add(originalTargetName);
        }

        if (this.imperativeCompletionFrame !== undefined) {
            return;
        }

        this.imperativeCompletionFrame = requestAnimationFrame(() => {
            this.imperativeCompletionFrame = undefined;

            if (this.disposed) {
                return;
            }

            const completions = this.tmodel.pendingImperativeCompletions;
            this.tmodel.pendingImperativeCompletions = new Map();

            TargetUtil.notifyCompiledImperativeCompletions(completions);

            getRunScheduler().schedule(1, `gpuImperativeComplete-${this.tmodel.oid}`);
        });
    }

    activateTarget(index, key) {
        return TargetExecutor.activateCompiledTarget(this, index, key);
    }

    pauseForVisibility() {
        if (this.disposed || this.visibilityPaused) {
            return;
        }

        this.visibilityPaused = true;

        const now = TUtil.now();

        for (const execution of this.activeRenderExecutions) {
            this.setChildAnimationPaused(execution, true);
            if (execution.segmentStartTime) {
                execution.pausedAt ??= now;
            }
        }

        if (this.animationFrameId !== undefined) {
            cancelAnimationFrame(this.animationFrameId);
            this.animationFrameId = undefined;
        }

        this.animationFrameRequested = false;
    }

    resumeForVisibility() {
        if (this.disposed || !this.tmodel.isVisible()) {
            return;
        }

        this.visibilityPaused = false;

        this.resumeRestored();
        this.startReady();

        if (this.startQueueIndex < this.startQueue.length ||
                this.loopQueue.length ||
                this.activeRenderExecutions.size) {
            this.requestAnimationFrame();
        }

        if (this.tmodel.particleValuesDirty || this.tmodel.activeChildTransitionKey) {
            this.tmodel.requestParticleRender();
        }
    }
        
    dispose() {
        if (this.disposed) {
            return;
        }

        this.disposed = true;
        
        if (this.animationFrameId !== undefined) {
            cancelAnimationFrame(this.animationFrameId);
            this.animationFrameId = undefined;
        }

        this.animationFrameRequested = false;
        this.startQueue.length = 0;
        this.startQueueIndex = 0;
        this.loopQueue.length = 0;
        
        if (this.imperativeCompletionFrame !== undefined) {
            cancelAnimationFrame(this.imperativeCompletionFrame);
            this.imperativeCompletionFrame = undefined;
        }

        if (this.originalCompletionFrame !== undefined) {
            cancelAnimationFrame(this.originalCompletionFrame);
            this.originalCompletionFrame = undefined;
        }
        
        for (const state of this.tmodel.childRuntimeStates) {
            if (!state) {
                continue;
            }

            state.cancelled = true;

            for (const execution of Object.values(state.executions || {})) {
                execution.cancelled = true;
            }
        }

        for (const group of [...this.groupAnimations.keys()]) {
            this.cancelGroupTargets(group);
        }
        this.groupAnimations.clear();
        this.restoredGroups = undefined;

        for (const execution of this.activeRenderExecutions) {
            execution.cancelled = true;

            const resolve = execution.resolve;
            execution.resolve = undefined;
            resolve?.();
        }

        this.activeRenderExecutions.clear();
        
        for (const bucket of this.waitBuckets?.values() ?? []) {
            clearTimeout(bucket.timeoutId);
            bucket.resolve();
        }

        this.waitBuckets?.clear();        
    }
}

export { ParticleRuntime };