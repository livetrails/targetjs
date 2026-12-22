import { TargetUtil } from "./TargetUtil.js";
import { TargetParser } from "./TargetParser.js";
import { TargetData } from "./TargetData.js";
import { TModel } from "./TModel.js";
import { TUtil } from "./TUtil.js";
import { AnimationUtil } from "./AnimationUtil.js"; 
import { Easing } from "./Easing.js";
import { getLoader, getRunScheduler, getLocationManager } from "./App.js";
import { TModelFactory } from "./TModelFactory.js";

/**
 * It is responsible for executing both declarative and imperative targets.
 */
class TargetExecutor {
    
    // Stage 5: the existing TargetExecutor also owns sequencing for compiled,
    // lightweight children. No full TModel is allocated per GPU particle.
    //
    // This is a backend-independent execution adapter: it expects a compact
    // runtime with childRuntimePrograms / childRuntimeStates and runTarget().
    // The runtime owns storage, cancellation, and property application;
    // TargetExecutor determines which targets execute and in what order.
    static async executeCompiledProgram(runtime, index, {
        mode = "main", startIndex = 0, sequenceId = "main"
    } = {}) {
        const state = runtime.tmodel.childRuntimeStates[index];
        const program = runtime.tmodel.childRuntimePrograms[index];

        if (runtime.disposed || !state || !program || !runtime.tmodel.childHandles[index]) {
            return false;
        }

        // Preserve the identity of the child across removals/reindexing.
        // Its original numeric index may become stale while awaiting a target.
        const currentIndex = () => runtime.tmodel.childRuntimeStates.indexOf(state);
        const canContinue = () => !runtime.disposed && !state.cancelled && currentIndex() >= 0;
        // A linked $ runs on changes to its source. Its source owns the whole
        // chain, including the last pending reaction, before $$ can advance.
        const afterTarget = position => {
            while (program[position]?.hasReactiveFollower) { position++; }
            return position + 1;
        };
        const skipInactive = position => {
            if (program[position]?.mode === "inactive") {
                do { position++; } while (position < program.length && program[position].mode !== "immediate");
            }
            return position;
        };
        let next = mode === "main" ? skipInactive(state.nextTargetIndex ?? startIndex) : startIndex;

        if (mode === "main") {
            // All leading immediate targets begin together. The first
            // deferred target waits for their collective completion.
            const immediate = [];
            while (canContinue() && next < program.length &&
                    program[next].mode === "immediate") {
                const targetIndex = next;
                next = skipInactive(afterTarget(next));
                state.nextTargetIndex = next;
                immediate.push(runtime.runTarget(
                    currentIndex(), program[targetIndex], targetIndex, sequenceId
                ));
            }
            if (immediate.length) {
                await Promise.all(immediate);
            }
            if (!canContinue()) {
                return false;
            }
        } else if (mode === "activation") {
            // activateTarget() runs the requested target (whatever its mode),
            // followed by the consecutive deferred targets only.
            if (next < 0 || next >= program.length) {
                return false;
            }
            const completed = await runtime.runTarget(
                currentIndex(), program[next], next, sequenceId
            );
            if (!completed || !canContinue()) {
                return false;
            }
            next = afterTarget(next);
        } else if (mode !== "continuation") {
            throw new Error(`Unknown compiled target sequence mode: ${mode}`);
        }

        while (canContinue() && next < program.length) {
            if (mode !== "main" && program[next].mode !== "deferred") {
                break;
            }
            const targetIndex = next;
            next = afterTarget(next);
            if (mode === "main") {
                next = skipInactive(next);
                state.nextTargetIndex = next;
            }
            const completed = await runtime.runTarget(
                currentIndex(), program[targetIndex], targetIndex, sequenceId
            );
            if (!canContinue() || (mode !== "main" && !completed)) {
                return false;
            }
        }
        return canContinue();
    }

    // Stage 5: per-target activation, cycles and loop transitions belong to
    // TargetExecutor, regardless of which backend writes the resulting values.
    // Property owners and execution records remain lightweight runtime data.
    static async executeCompiledTarget(runtime, index, runtimeTarget, targetIndex,
            sequenceId = "main", owner) {
        if (runtime.disposed || runtimeTarget.requiresRuntime === false) {
            return false;
        }

        const state = runtime.tmodel.childRuntimeStates[index];
        const child = runtime.tmodel.childHandles[index];
        if (!state || !child || state.cancelled) {
            return false;
        }

        const targetName = TargetUtil.getTargetName(runtimeTarget.targetName);
        if (sequenceId === "main" && state.overriddenMainTargets?.[targetName]) {
            return false;
        }
        const automaticLoop = sequenceId.startsWith("loop:");
        if (automaticLoop && runtime.isTargetUpdating(index, targetName, sequenceId, targetIndex)) {
            runtime.blockLoop(index, targetIndex);
            return false;
        }

        runtime.cancelPropertyExecutions(index, targetName, sequenceId, targetIndex);
        let owners = runtime.propertyOwners.get(state);
        if (!owners) {
            owners = new Map();
            runtime.propertyOwners.set(state, owners);
        }
        const ownership = { sequenceId, targetIndex };
        owners.set(targetName, ownership);
        const cycleKey = runtime.getExecutionId(sequenceId, targetIndex);
        state.targetCycles ??= {};

        const isCancelled = () =>
            runtime.disposed || state.cancelled || !child.exists() ||
            owners.get(targetName) !== ownership ||
            (owner && child.targetValues[runtimeTarget.imperativeKey] !== owner);

        const target = runtimeTarget.target;
        if (runtimeTarget.hasReactiveFollower) {
            const follower = runtime.tmodel.childRuntimePrograms[index][targetIndex + 1];
            // Keep promises on the live owner, outside the serializable child state.
            // Coalesce changes while a slower follower is running.
            const updateFollower = async () => {
                ownership.running = true;
                try {
                    do {
                        ownership.pending = false;
                        await runtime.runTarget(child.index, follower, targetIndex + 1, sequenceId);
                    } while (ownership.pending && !isCancelled());
                } catch (error) {
                    ownership.error = error;
                } finally {
                    ownership.running = false;
                }
            };
            ownership.react = () => {
                if (ownership.running) {
                    ownership.pending = true;
                } else {
                    ownership.reaction = updateFollower();
                }
            };
        }

        try {
            while (!isCancelled()) {
                if (runtimeTarget.mode === "reactive") {
                    runtime.prepareChildCallback(child, runtimeTarget);
                }
                if (runtime.isIntervalTarget(runtimeTarget)) {
                    await runtime.runIntervalTarget(child.index, runtimeTarget, targetIndex, sequenceId, isCancelled);
                } else if (runtimeTarget.renderable) {
                    await runtime.runRenderTarget(child.index, runtimeTarget, targetIndex, sequenceId, isCancelled);
                } else {
                    await runtime.runRuntimeTarget(child.index, runtimeTarget, targetIndex, sequenceId, isCancelled);
                }
                if (isCancelled()) {
                    return false;
                }

                if (ownership.finished) { break; }
                const completedCycles = (state.targetCycles[cycleKey] || 0) + 1;
                const cycles = runtime.getTargetCycles(runtimeTarget, child, completedCycles - 1);
                if (completedCycles >= cycles) {
                    break;
                }
                state.targetCycles[cycleKey] = completedCycles;
            }

            if (isCancelled()) {
                return false;
            }
            if (ownership.react) {
                // A constant result, interval or void function may have no changed frame.
                if (!ownership.reaction) { ownership.react(); }
                await ownership.reaction;
                if (ownership.error) { throw ownership.error; }
                if (isCancelled()) { return false; }
            }
            if (!runtimeTarget.imperativeKey && typeof target.onComplete === "function") {
                runtime.prepareChildCallback(child, runtimeTarget);
                const { pending } = runtime.invokeChildFunction(child, target, target.onComplete);
                if (pending?.length) {
                    await Promise.all(pending);
                }
                if (isCancelled()) { return false; }
            }
            if (!ownership.finished && !sequenceId.startsWith("imperative:") && runtime.isTargetInLoop(runtimeTarget, child)) {
                runtime.queueLoop(child.index, targetIndex);
            } else if (automaticLoop) {
                delete state.loopTargets[targetIndex];
                runtime.completeIfReady(child.index);
            }
            return true;
        } finally {
            if (owners.get(targetName) === ownership) {
                owners.delete(targetName);
                if (child.exists()) {
                    runtime.queueBlockedLoops(child.index, targetName);
                }
            }
            delete state.targetCycles[cycleKey];
        }
    }

    // Stage 7: resolve compiled cycles/loops at the shared execution boundary,
    // preserving the same callback context as the previous lightweight path.
    static isCompiledTargetInLoop(runtimeTarget, child) {
        const loop = runtimeTarget.target.loop;
        return (typeof loop === "function" ? loop.call(child, runtimeTarget.key) : loop) === true;
    }

    static getCompiledTargetCycles(runtimeTarget, child, cycle) {
        const option = runtimeTarget.target.cycles;
        const cycles = typeof option === "function" ? option.call(child, cycle) : option;
        return Math.max(1, Math.floor(Number(cycles) || 1));
    }

    // Stage 6: normal TModels and lightweight GPU children share imperative
    // target metadata and ownership. The GPU adapter supplies only whether
    // this particular property is drawable by the GPU backend.
    static normalizeCompiledImperativeTarget(rawTarget, steps, interval, easing) {
        const outerList = TargetParser.isListTarget(rawTarget) ? rawTarget : undefined;
        const specification = outerList ? { value: outerList.list } :
            TargetParser.isTargetSpecObject(rawTarget) ? { ...rawTarget } : { value: rawTarget };
        const innerList = TargetParser.isListTarget(specification.value) ? specification.value : undefined;
        const list = outerList ?? innerList;

        return {
            value: list ? list.list : specification.value,
            steps: specification.steps ?? list?.steps ?? steps ?? 0,
            interval: specification.interval ?? list?.interval ?? interval ?? 0,
            easing: specification.easing ?? list?.easing ?? easing,
            cycles: specification.cycles ?? list?.cycles ?? 1,
            pauseOn: specification.pauseOn ?? list?.pauseOn
        };
    }

    static registerCompiledImperativeValue(child, imperativeKey, normalized,
            originalTargetName, originalTModel) {
        // Each replacement gets a fresh object; late completions from the
        // previous owner are ignored even if the same property is reused.
        if (!TargetUtil.isSafeTargetKey(imperativeKey) || child.targetValues === Object.prototype) {
            return;
        }
        const oldEpoch = TargetUtil.getOwnTarget(child.targetValues, imperativeKey)?.epoch ?? 0;
        const targetValue = TargetUtil.emptyValue();
        targetValue.epoch = oldEpoch;
        child.targetValues[imperativeKey] = targetValue;

        TargetExecutor.assignImperativeTargetValue(
            child, imperativeKey, originalTargetName, originalTModel
        );
        TargetExecutor.assignSingleTarget(
            targetValue, normalized.value, undefined, normalized.steps,
            normalized.cycles, normalized.interval, normalized.easing
        );
        TargetExecutor.assignTargetOptions(targetValue, { pauseOn: normalized.pauseOn });
        targetValue.status = 'updating';
        child.addToUpdatingTargets(imperativeKey);
        return targetValue;
    }

    static startCompiledImperative(runtime, index, runtimeTarget, sequenceId, owner,
            { trackFunctionAction = false } = {}) {
        const state = runtime.tmodel.childRuntimeStates[index];
        const child = runtime.tmodel.childHandles[index];
        if (runtime.disposed || !state || !child) {
            return false;
        }

        const targetIndex = 0;
        const promise = runtime.runTarget(index, runtimeTarget, targetIndex, sequenceId, owner);

        // Preserve the existing contract: imperative targets started inside a
        // sequential function block that block until their promises settle.
        if (trackFunctionAction) {
            runtime.currentFunctionActions?.pending.push(promise);
        }

        Promise.resolve(promise).then(
            completed => TargetUtil.finalizeCompiledImperative(
                runtime, child, runtimeTarget.imperativeKey, owner, completed === true
            ),
            error => {
                TargetUtil.finalizeCompiledImperative(
                    runtime, child, runtimeTarget.imperativeKey, owner, false
                );
                console.error(error);
            }
        );

        return promise;
    }

    static executeCompiledImperativeTarget(runtime, index, key, rawTarget,
            steps, interval, easing, originalTargetName, originalTModel,
            { renderable = false } = {}) {
        const child = runtime.tmodel.childHandles[index];
        const state = runtime.tmodel.childRuntimeStates[index];
        if (runtime.disposed || !child || !state || state.cancelled || !TargetUtil.isSafeTargetKey(key)) {
            return;
        }

        const cleanKey = TargetUtil.getTargetName(key);
        const imperativeKey = key.endsWith('+') ? key : `${key}+`;
        const normalized = TargetExecutor.normalizeCompiledImperativeTarget(
            rawTarget, steps, interval, easing
        );
        const owner = TargetExecutor.registerCompiledImperativeValue(
            child, imperativeKey, normalized, originalTargetName, originalTModel
        );
        const runtimeTarget = {
            targetName: cleanKey,
            imperativeKey,
            renderable,
            originalTargetName,
            originalTargetIsParent: originalTModel === runtime.tmodel,
            target: normalized
        };

        if (!state.mainFinished) {
            (state.overriddenMainTargets ??= {})[cleanKey] = true;
        }

        const sequenceId = `imperative:${index}:${imperativeKey}:${++runtime.imperativeSequenceCount}`;
        return TargetExecutor.startCompiledImperative(
            runtime, index, runtimeTarget, sequenceId, owner,
            { trackFunctionAction: true }
        );
    }

    static resumeCompiledImperativeTarget(runtime, index, execution) {
        const child = runtime.tmodel.childHandles[index];
        const state = runtime.tmodel.childRuntimeStates[index];
        const runtimeTarget = execution?.imperativeTarget;
        if (runtime.disposed || !child || !state || !runtimeTarget ||
                (execution.kind !== 'render' && execution.kind !== 'runtime')) {
            return false;
        }

        const imperativeKey = execution.imperativeKey ?? runtimeTarget.imperativeKey ??
            `${runtimeTarget.targetName}+`;
        if (!TargetUtil.isSafeTargetKey(imperativeKey)) {
            return false;
        }
        if (execution.segmentReady && execution.interval > 0) {
            execution.segmentStartTime = TUtil.now() - execution.step * execution.interval;
            execution.pausedAt = undefined;
        }

        const originalTModel = runtimeTarget.originalTargetIsParent ? runtime.tmodel : undefined;
        const normalized = TargetExecutor.normalizeCompiledImperativeTarget(
            runtimeTarget.target,
            runtimeTarget.target.steps,
            runtimeTarget.target.interval,
            runtimeTarget.target.easing
        );
        const owner = TargetExecutor.registerCompiledImperativeValue(
            child, imperativeKey, normalized, runtimeTarget.originalTargetName,
            originalTModel
        );
        const resumedTarget = { ...runtimeTarget, imperativeKey };
        TargetExecutor.startCompiledImperative(
            runtime, index, resumedTarget, execution.sequenceId, owner
        );
        return true;
    }

    static activateCompiledTarget(runtime, index, key) {
        if (!Number.isInteger(index) || index < 0 || !TargetUtil.isSafeTargetKey(key)) {
            return false;
        }
        const state = runtime.tmodel.childRuntimeStates[index];
        const program = runtime.tmodel.childRuntimePrograms[index];
        if (runtime.disposed || !state || !program) {
            return false;
        }

        const startIndex = runtime.findTargetIndex(index, key);
        if (startIndex < 0) {
            throw new Error(`GPU child target "${key}" cannot be activated because it is not in the child runtime program.`);
        }
        const runtimeTarget = program[startIndex];
        if (runtime.isIntervalTarget(runtimeTarget)) {
            throw new Error(`GPU child target "${key}" cannot be activated.`);
        }

        const activationId = `${runtimeTarget.key}-${++state.activationCount}`;
        const sequenceId = `activation:${activationId}`;
        const activeTargets = TargetUtil.ensureChildTargetMap(runtime.activeTargets, index);

        TargetUtil.reactivateCompiledChild(runtime.tmodel, state);

        const promise = Promise.resolve()
            .then(() => {
                const currentIndex = runtime.tmodel.childRuntimeStates.indexOf(state);
                if (currentIndex >= 0) {
                    return runtime.runActivatedSequence(currentIndex, startIndex, sequenceId);
                }
            })
            .catch(error => console.error(error))
            .finally(() => {
                TargetUtil.finishCompiledActivation(runtime, state, activeTargets, activationId);
            });

        activeTargets[activationId] = promise;
        return true;
    }

    static prepareTarget(tmodel, key) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        if (targetValue && tmodel.isExecuted(key)) {

            if (tmodel.getTargetCycles(key) > 1 && tmodel.getTargetCycle(key) < tmodel.getTargetCycles(key) - 1) {
                tmodel.incrementTargetCycle(key);
            } else {
                tmodel.resetTargetCycle(key);
            }
            tmodel.resetTargetStep(key);
            tmodel.resetTargetInitialValue(key);

            targetValue.onCompleteFired = false;
        }
    }
    
    static executeDeclarativeTarget(tmodel, key, { prepare = false, schedule = true } = {}) {
        if (!TUtil.isDefined(TargetUtil.getOwnTarget(tmodel.targets, key))) {
            return;
        }
        return TargetUtil.withContext(tmodel, key, () => {
            if (prepare) {
                TargetExecutor.prepareTarget(tmodel, key);
            }

            const cleanKey = TargetUtil.getTargetName(key);
            tmodel.allTargetMap[cleanKey] = key;
            TargetExecutor.resolveTargetValue(tmodel, key);
            const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
            if (targetValue) {
                TargetExecutor.updateTarget(tmodel, targetValue, key, false, undefined, schedule);
            }
        });
    }
    
    static assignImperativeTargetValue(tmodel, key, originalTargetName, originalTModel) {
        const targetValue = TargetUtil.ensureTargetValue(tmodel, key);
        if (!targetValue) {
            return;
        }

        targetValue.isImperative = true;
        targetValue.originalTargetName = originalTargetName;
        targetValue.originalTModel = originalTModel;
        targetValue.epoch++;

        return targetValue;
    }

    static resetImperativeProgress(targetValue) {
        targetValue.step = 0;
        targetValue.cycle = 0;

        if (Array.isArray(targetValue.valueList)) {
            targetValue.valuePointer = 1;
        } else {
            targetValue.valuePointer = 0;
        }
    }
    
        
    static executeImperativeTarget(tmodel, key, value, steps, interval, easing, originalTargetName, originalTModel, cycles = 1, options = {}) {
        const snapUpdates = new Map();

        TargetExecutor._executeImperativeTarget(
            tmodel, key, value, steps, interval, easing, originalTargetName, originalTModel, cycles, options, snapUpdates
        );

        if (snapUpdates.size) {
            AnimationUtil.overrideAnimatedKeyWithSnap(tmodel, [...snapUpdates.keys()], [...snapUpdates.values()]);
        }
    }

    static _executeImperativeTarget(tmodel, key, value, steps, interval, easing, originalTargetName, originalTModel, cycles = 1, options = {}, snapUpdates) {
        let targetValue;

        if (!TargetUtil.isSafeTargetKey(key) || tmodel.targetValues === Object.prototype) {
            return;
        }
        const cleanKey = TargetUtil.getTargetName(key);
        key = !key.endsWith('+') ? key + '+' : key;
        tmodel.allTargetMap[cleanKey] = key;

        if (TargetParser.isListTarget(value)) {
            const vSteps = TUtil.isDefined(value.steps) ? value.steps : steps;
            const vInterval = TUtil.isDefined(value.interval) ? value.interval : interval;
            const vEasing = TUtil.isDefined(value.easing) ? value.easing : easing;
            const vCycles = TUtil.isDefined(value.cycles) ? value.cycles : cycles;

            targetValue = TargetExecutor.assignImperativeTargetValue(tmodel, key, originalTargetName, originalTModel);
            TargetExecutor.assignListTarget(tmodel, key, targetValue, value.list, value.list[0], vSteps, vInterval, vEasing, vCycles);
        } else if (TargetParser.isTargetSpecObject(value)) {

            const targetOptions = TargetExecutor.getTargetOptions(value);
            const valueArray = TargetParser.getValueStepsCycles(tmodel, key, value);
            const newValue = valueArray[0];
            const newSteps = TUtil.isDefined(valueArray[1]) ? valueArray[1] : steps;
            const newInterval = TUtil.isDefined(valueArray[2]) ? valueArray[2] : interval;
            const newEasing = TUtil.isDefined(valueArray[3]) ? valueArray[3] : easing;
            const newCycles = TUtil.isDefined(valueArray[4]) ? valueArray[4] : cycles; 

            TargetExecutor._executeImperativeTarget(
                tmodel, key, newValue, newSteps, newInterval, newEasing,
                originalTargetName, originalTModel, newCycles, targetOptions, snapUpdates);

            return;
        } else if (TargetParser.isObjectTarget(key, value)) {
            const completeValue = TargetData.cssFunctionMap[key] ? { ...TargetData.cssFunctionMap[key], ...value } : value;

            Object.keys(completeValue).forEach(objectKey => {
                if (!TargetUtil.isSafeTargetKey(objectKey)) {
                    return;
                }
                let newValue = completeValue[objectKey];
                let newSteps = steps;
                let newInterval = interval;
                let newEasing = easing;
                let newCycles = cycles;
                let newOptions = options;

                if (typeof newValue === 'object' && !TargetParser.isListTarget(newValue)) {
                    newOptions = TargetExecutor.getTargetOptions(newValue);

                    const valueArray = TargetParser.getValueStepsCycles(tmodel, objectKey, newValue);

                    newValue = valueArray[0];
                    newSteps = TUtil.isDefined(valueArray[1]) ? valueArray[1] : steps;
                    newInterval = TUtil.isDefined(valueArray[2]) ? valueArray[2] : interval;
                    newEasing = TUtil.isDefined(valueArray[3]) ? valueArray[3] : easing;
                    newCycles = TUtil.isDefined(valueArray[4]) ? valueArray[4] : cycles;
                }

                TargetExecutor._executeImperativeTarget(
                    tmodel, objectKey, newValue, newSteps, newInterval, newEasing,
                    originalTargetName, originalTModel, newCycles, newOptions, snapUpdates);
            });
        } else {
            if (typeof value === 'object' && !TargetParser.isListTarget(value)) {
                const valueArray = TargetParser.getValueStepsCycles(tmodel, key, value);
                
                if (value !== valueArray[0]) {
                    value = valueArray[0];
                    steps = TUtil.isDefined(valueArray[1]) ? valueArray[1] : steps;
                    interval = TUtil.isDefined(valueArray[2]) ? valueArray[2] : interval;
                    easing = TUtil.isDefined(valueArray[3]) ? valueArray[3] : easing;
                    cycles = TUtil.isDefined(valueArray[4]) ? valueArray[4] : cycles;

                    TargetExecutor._executeImperativeTarget(
                        tmodel, key, value, steps, interval, easing,
                        originalTargetName, originalTModel, cycles, options, snapUpdates);

                    return;
                }
            }

            targetValue = TargetExecutor.assignImperativeTargetValue(tmodel, key, originalTargetName, originalTModel);
            TargetExecutor.assignSingleTarget(targetValue, value, undefined, steps, cycles, interval, easing);
        }

        if (targetValue) {
            TargetExecutor.resetImperativeProgress(targetValue);
            TargetExecutor.assignTargetOptions(targetValue, options);

            if (targetValue.steps > 0 && tmodel.noDomUpdatingTargets?.has(key)) {
                targetValue.catchupAt = TUtil.now();
            }
            
            TargetExecutor.updateTarget(tmodel, targetValue, key, true, snapUpdates);

            if (tmodel.isTargetDone(key)) {
                TargetUtil.shouldActivateNextTarget(tmodel, key);
            }
        }
    }
    
    static updateTarget(tmodel, targetValue, key, enforce, snapUpdates, schedule = true) {
        tmodel.setLastUpdate(key);

        const isFetchRequest = !targetValue.isImperative &&
            (TargetParser.isFetchTarget(key, targetValue.value) ||
             TargetParser.isFetchImageTarget(key, targetValue.value));

        // Fetch request values describe the input; the loader owns the result.
        if (tmodel.getTargetSteps(key) === 0 && !isFetchRequest) {
            TargetExecutor.snapActualToTarget(tmodel, key, snapUpdates);
        }

        targetValue.executionFlag = true;
        targetValue.executionCount++;

        if (!targetValue.snapAnimation) {
            tmodel.addToStyleTargetList(key, enforce);
        }

        tmodel.setTargetMethodName(key, 'value');

        const newStatus = TargetExecutor.calculateTargetStatus(tmodel, targetValue, key);

        tmodel.setTargetStatus(key, newStatus);
        
        if (newStatus === 'updating' && tmodel.isTargetImperative(key)) {
            getLocationManager().queueEarlyVisualTarget(tmodel, key);
        }

        // A synchronous caller can finish a one-shot action in the current
        // pass. Always schedule unfinished work using the usual rules.
        if (!schedule && newStatus === 'done') {
            return;
        }

        const shouldSchedule = tmodel.isTargetImperative(key) || tmodel.shouldScheduleRun(key);

        if (!TargetData.ignoreRerun[key] && shouldSchedule) {
            getRunScheduler().schedule(1, `updateTarget-${tmodel.oid}-${key}`);
        }
    }
    
    static calculateTargetStatus(tmodel, targetValue, key) {

        const valuePointer = tmodel.getValueListPointer(key);
        const cycle = tmodel.getTargetCycle(key);
        const cycles = tmodel.getTargetCycles(key);
        const step = tmodel.getTargetStep(key);
        const steps = tmodel.getTargetSteps(key);

        if (targetValue.snapAnimation) {
            return 'done';
        } else if (step < steps) {
            return 'updating';
        } else if (Array.isArray(targetValue.valueList) && valuePointer < targetValue.valueList.length - 1) {
            return 'updating'; 
       } else if (tmodel.isTargetInLoop(key) || cycle < cycles - 1) {
            return 'active'; 
        } else if (TargetUtil.hasFetchAction(tmodel, key) && !getLoader().isLoadingSuccessful(tmodel, key)) {
            return 'fetching';         
        } else {
            return 'done';
        }
    }

    static assignListTarget(tmodel, key, targetValue, valueList, initialValue, steps, interval, easing, cycles) {
        targetValue.valueList = valueList;
        
        targetValue.stepList = Array.isArray(steps) ? steps : (TUtil.isDefined(steps) ? [steps] : [1]);
        targetValue.intervalList = Array.isArray(interval) ? interval : (TUtil.isDefined(interval) ? [interval || 8] : [8]);
        targetValue.easingList = Array.isArray(easing) ? easing : (TUtil.isDefined(easing) ? [easing] : [Easing.LINEAR]);

        targetValue.cycles = cycles;
        
        targetValue.valuePointer = 1;        
        targetValue.value = valueList[1];
        targetValue.initialValue = initialValue;
        targetValue.steps = targetValue.stepList[0];
        targetValue.interval = targetValue.intervalList[0];
        targetValue.easing = targetValue.easingList[0];

        targetValue.step = 0;
        targetValue.snapAnimation = false;

        tmodel.val(key, initialValue);
        tmodel.setActual(key, initialValue);
    }

    static assignSingleTarget(targetValue, value, initialValue, steps, cycles, interval, easing) {
        if (!targetValue || targetValue === Object.prototype) {
            return;
        }
        delete targetValue.valueList;
        delete targetValue.stepList;
        delete targetValue.intervalList;
        delete targetValue.easingList;
        
        if (TUtil.isDefined(targetValue.valuePointer)) {
            targetValue.valuePointer = 0;
        }   

        targetValue.initialValue = initialValue;
        targetValue.lastValue = targetValue.value;
        targetValue.value = value;
        targetValue.steps = steps || 0;
        targetValue.cycles = cycles || 1;
        targetValue.interval = interval || 0;
        targetValue.easing = easing;
        targetValue.snapAnimation = false;        
    }

    static snapActualToTarget(tmodel, key, snapUpdates) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        if (!targetValue) {
            return;
        }
        let newValue;

        if (Array.isArray(targetValue.valueList)) {
            targetValue.valuePointer = targetValue.valueList.length - 1;
            newValue = targetValue.valueList[targetValue.valuePointer];
            targetValue.value = newValue;
        } else {
            const value = targetValue.value;
            newValue = typeof value === 'function' ? value.call(tmodel) : value;
        }

        const valueChanged = tmodel.val(key) !== newValue;

        const cleanKey = TargetUtil.getTargetName(key);
        const animatedKey = [...(tmodel.animatingMap?.keys() ?? [])].find(
            animatedKey => TargetUtil.getTargetName(animatedKey) === cleanKey
        );

        const isAnimating = !!animatedKey;

        if (!valueChanged && !isAnimating) {
            return;
        }

        if (valueChanged) {
            tmodel.val(key, newValue);
            tmodel.setActual(key, newValue);
            TUtil.handleValueChange(tmodel, key);
        }

        if (!isAnimating || !tmodel.hasValidAnimation() || !tmodel.canBeAnimated(key)) {
            targetValue.snapAnimation = false;
            return;
        }

        targetValue.snapAnimation = true;

        if (snapUpdates) {
            snapUpdates.set(key, newValue);
            return;
        }

        AnimationUtil.overrideAnimatedKeyWithSnap(tmodel, key, newValue);
    }

    static getTargetOptions(value) {
        const options = {};

        if (!value || typeof value !== 'object') {
            return options;
        }

        if (Object.prototype.hasOwnProperty.call(value, 'pauseOn')) {
            options.pauseOn = value.pauseOn;
        }

        return options;
    }
    
    static assignTargetOptions(targetValue, options) {
        if (!options) {
            return;
        }

        if (Object.prototype.hasOwnProperty.call(options, 'pauseOn')) {
            targetValue.pauseOn = options.pauseOn;
        } else {
            delete targetValue.pauseOn;
        }
    }

    // A 2D GPU draw program cannot represent a CSS 3D transform. Keep those
    // transforms on real DOM-backed TModels; 2D GPU children may still render
    // inside a 3D-transformed TModel host using the host's own canvas.
    static requiresCss3DTransform(definition) {
        if (!TargetParser.isPlainObject(definition)) {
            return false;
        }

        const keys = [
            'z', 'translateZ', 'rotateX', 'rotateY', 'rotate3DX', 'rotate3DY', 'rotate3DZ', 'rotate3DAngle',
            'perspective', 'transformStyle', 'backfaceVisibility'
        ];
        return keys.some(key => Object.hasOwn(definition, key));
    }

    // A 3D-transformed face may remain a ParticleTModel host when its *children*
    // explicitly request 2D WebGPU drawing. Its CSS element supplies the 3D
    // transformation; its canvas supplies the GPU pixels. It must NOT be
    // compiled as a lightweight GPU group (which cannot execute CSS 3D).
    static hasExplicitGpuChildCollection(definition) {
        if (!TargetParser.isPlainObject(definition)) {
            return false;
        }

        return TargetParser.getNestedChildren(definition).some(([key, target]) => {
            const cleanKey = TargetUtil.getTargetName(key);
            return (cleanKey === 'children' || cleanKey === 'addChildren') && target?.renderer === 'gpu';
        });
    }

    // Stage 1 of renderer-independent child creation. TargetExecutor chooses
    // whether a definition needs the ordinary TModel lifecycle; the GPU owner
    // only supplies the optimized drawing path for compatible primitives.
    // This is deliberately conservative: unknown dynamic collection results
    // are not evaluated here (their value() functions have observable effects).
    static canUseGpu3D(parent) {
        const owner = parent?.gpuOwner ?? parent?.gpuSurfaceOwner ?? parent;
        const perspective = owner?.val?.('perspective') ?? owner?.targets?.perspective;
        return owner?.targets?.renderer === 'gpu' && Number(perspective) > 0;
    }

    static requiresFullTModel(definition, visited = new WeakSet(), allowGpu3D = false) {
        if (!TargetParser.isPlainObject(definition) || visited.has(definition)) {
            return false;
        }
        visited.add(definition);

        if (!allowGpu3D && TargetExecutor.requiresCss3DTransform(definition)) {
            return true;
        }

        // A DOM renderer boundary inside a GPU tree needs a full TModel.
        // The lightweight GPU tree cannot host DOM nodes/collections directly.
        if (definition.renderer === 'dom') {
            return true;
        }

        // These require features the current particle shader/runtime does not
        // implement. They must not be silently dropped under renderer:'gpu'.
        const domTargets = new Set([
            'element', 'html', 'text', 'textOnly', 'fetch', 'fetchImage',
            'backgroundImage', 'image', 'src', 'attributes', 'css', 'style'
        ]);

        for (const [key] of Object.entries(definition)) {
            const cleanKey = TargetUtil.getTargetName(key);
            // explodeChildren is a child-producing control target. A GPU leaf
            // cannot own its sequencing/completion or serve as a named TModel.
            // Keep the GPU renderer, but run this subtree through a real TModel.
            if (TargetParser.isExplodeChildrenTarget(key)) {
                return true;
            }
            if (domTargets.has(cleanKey) || /^on(?:Click|Input|Change|Submit|Key|Mouse|Touch|Pointer|Focus|Blur)/.test(key)) {
                return true;
            }
            // An addChildren$$/children$$ target needs normal cycles, target
            // activation and completion. A GPU tree constructor must not run
            // its value() once during initial construction.
            if ((cleanKey === 'children' || cleanKey === 'addChildren') && key.endsWith('$')) {
                return true;
            }
        }

        for (const [key, value] of TargetParser.getNestedChildren(definition)) {
            const cleanKey = TargetUtil.getTargetName(key);
            if (cleanKey !== 'children' && cleanKey !== 'addChildren') {
                if (TargetExecutor.requiresFullTModel(value, visited, allowGpu3D)) {
                    return true;
                }
                continue;
            }

            const config = TargetParser.isTargetSpecObject(value) ? value : { value };
            if (config.renderer === 'dom') {
                return true;
            }
            const entries = Array.isArray(config.value) ? config.value : [config.value];
            if (entries.some(entry => TargetExecutor.requiresFullTModel(entry, visited, allowGpu3D))) {
                return true;
            }
        }
        return false;
    }

    // Expands nested GPU definitions in declaration order. DOM TModels already
    // execute named children/children/addChildren recursively, so they use the
    // ordinary child creation path instead of this synchronous GPU expansion.
    static addChildTree(parent, name, definition, gpuOwner) {
        if (!TargetParser.isPlainObject(definition)) {
            throw new TypeError(`GPU child ${name} must be a plain object`);
        }

        const node = gpuOwner.addGpuLogicalChild(parent, name, definition);
        if (!node) {
            return node;
        }

        for (const [key, raw] of TargetParser.getNestedChildren(definition)) {
            const cleanKey = TargetUtil.getTargetName(key);
            if (cleanKey === 'children' || cleanKey === 'addChildren') {
                TargetExecutor.addChildrenTree(node, key, raw, gpuOwner);
            } else {
                TargetExecutor.addChildTree(node, key, raw, gpuOwner);
            }
        }

        return node;
    }

    static addChildrenTree(parent, key, target, gpuOwner) {
        if (target?.renderer === 'dom') {
            throw new Error("A DOM collection cannot be nested inside a GPU group");
        }
        if (target?.active === false) {
            parent.deferredChildren ??= {};
            parent.deferredChildren[key] = target;
            return;
        }

        const config = TargetParser.isTargetSpecObject(target) ? target : { value: target };
        const count = config.instances === undefined ? 1 :
            (typeof config.instances === 'function' ? config.instances.call(parent) : config.instances);
        const instances = Math.max(0, Math.floor(Number(count) || 0));
        const output = [];
        const evaluated = new Map();

        for (let i = 0; i < instances; i++) {
            const result = typeof config.value === 'function'
                ? config.value.call(parent, i)
                : config.value;
            evaluated.set(i, result);
            if (Array.isArray(result)) {
                output.push(...result);
            } else if (result !== undefined && result !== null) {
                output.push(result);
            }
        }

        // A dynamic GPU collection can produce a fetchImage/HTML child only
        // AFTER its value(i) executes. Promote that whole named collection to
        // normal TModel execution rather than silently discarding the child's
        // targets. Keep the already-evaluated first batch so value() is not
        // called twice when the collection restarts on the TModel path.
        if (output.some(value => TargetExecutor.requiresFullTModel(value, new WeakSet(), TargetExecutor.canUseGpu3D(gpuOwner)))) {
            const error = new Error('GPU collection produced a child requiring the TModel lifecycle');
            error.code = 'GPU_COLLECTION_REQUIRES_TMODEL';
            error.collection = target;
            error.evaluated = evaluated;
            throw error;
        }

        // A named target and nested collection share the same insertion order.
        const cleanKey = TargetUtil.getTargetName(key);
        const counters = parent.collectionCounts ??= Object.create(null);
        let next = counters[cleanKey] ?? 0;
        for (const definition of output) {
            TargetExecutor.addChildTree(parent, `${cleanKey}[${next++}]`, definition, gpuOwner);
        }
        counters[cleanKey] = next;
    }

    // Stage 8: preserve the first dynamic collection batch when promoting a
    // GPU logical group to a TModel. Subsequent calls use the real user value()
    // (including future cycles); the original definition is never mutated.
    static preservePromotedCollection(definition, collection, evaluated) {
        const transform = node => {
            if (!TargetParser.isPlainObject(node)) {
                return node;
            }
            if (node === collection) {
                const config = TargetParser.isTargetSpecObject(node) ? node : { value: node };
                const originalValue = config.value;
                const pending = new Map(evaluated);
                return {
                    ...config,
                    value: function(i, ...args) {
                        if (pending.has(i)) {
                            const cached = pending.get(i);
                            pending.delete(i);
                            return cached;
                        }
                        return typeof originalValue === 'function'
                            ? originalValue.call(this, i, ...args) : originalValue;
                    }
                };
            }
            const next = { ...node };
            for (const [key, child] of TargetParser.getNestedChildren(node)) {
                next[key] = transform(child);
            }
            return next;
        };
        return transform(definition);
    }

    static forceDomDescendants(definition) {
        if (Array.isArray(definition)) {
            return definition.map(value => TargetExecutor.forceDomDescendants(value));
        }
        if (!TargetParser.isPlainObject(definition)) {
            return definition;
        }
        // An explicit GPU node starts a new renderer boundary, just as an
        // explicit GPU collection does below. Do not rewrite its descendants.
        if (definition.renderer === 'gpu') {
            return definition;
        }

        const result = { ...definition };
        for (const [key, value] of TargetParser.getNestedChildren(definition)) {
            const cleanKey = TargetUtil.getTargetName(key);
            if (cleanKey !== 'children' && cleanKey !== 'addChildren') {
                result[key] = TargetExecutor.forceDomDescendants(value);
                continue;
            }
            const spec = TargetParser.isTargetSpecObject(value) ? value : { value };
            // An explicitly GPU-rendered collection is its own renderer boundary.
            if (spec.renderer === 'gpu') {
                result[key] = spec;
                continue;
            }
            const original = spec.value;
            result[key] = {
                ...spec,
                renderer: 'dom',
                value: typeof original === 'function'
                    ? function(...args) { return TargetExecutor.forceDomDescendants(original.apply(this, args)); }
                    : TargetExecutor.forceDomDescendants(original)
            };
        }
        return result;
    }

    // One precedence rule for named children, collections and GPU owners.
    // An absent preference stays "auto" so the factory can inspect the node.
    static getRequestedChildRenderer(tmodel, definition, key) {
        if (!TUtil.webGpuAvailable || TUtil.webGpuDeviceFailed) {
            return 'dom';
        }
        for (const renderer of [
            definition?.renderer,
            tmodel.targets?.[key]?.renderer,
            tmodel.gpuChildRenderer,
            tmodel.targets?.renderer
        ]) {
            if (renderer === 'dom' || renderer === 'gpu') {
                return renderer;
            }
        }
        return 'auto';
    }

    // Full-model construction after the lightweight GPU path has been ruled
    // out. Keep automatic factory selection distinct from explicit DOM/GPU
    // placement. Both TModel and ParticleTModel have the full target lifecycle.
    static createRoutedTModel(parent, key, definition, renderer, { forceFullLifecycle = false } = {}) {
        if (renderer === 'dom') {
            return TargetExecutor.createTModel(key, {
                ...TargetExecutor.forceDomDescendants(definition), renderer: 'dom'
            });
        }

        if (renderer !== 'gpu') {
            const child = TargetExecutor.createTModel(key, { ...definition });
            // Factory-inferred GPU collections can also live on a CSS 3D face.
            if (typeof child.addGpuChild === 'function' && !TargetExecutor.canUseGpu3D(parent) &&
                    TargetExecutor.requiresCss3DTransform(definition) &&
                    TargetExecutor.hasExplicitGpuChildCollection(definition)) {
                child.dom3DHost = true;
            }
            return child;
        }

        const gpu3D = TargetExecutor.canUseGpu3D(parent);
        const fullLifecycle = forceFullLifecycle ||
            TargetExecutor.requiresFullTModel(definition, new WeakSet(), gpu3D);
        const gpuExplosionHost = Object.entries(definition).some(([key, target]) =>
            TargetParser.isExplodeChildrenTarget(key) && target?.renderer !== 'dom');
        const gpuCss3DHost = !gpu3D && TargetExecutor.requiresCss3DTransform(definition) &&
            TargetExecutor.hasExplicitGpuChildCollection(definition);
        // Keep existing placement: local GPU layers for groups/explosions;
        // ordinary hosts for standalone leaves and promoted complex branches.
        const gpuIsland = gpuExplosionHost || gpuCss3DHost ||
            (!fullLifecycle && TargetParser.hasNestedChildren(definition));
        const child = TargetExecutor.createTModel(key, {
            ...definition, renderer: gpuIsland ? 'gpu' : 'dom'
        });
        if (gpuCss3DHost) {
            child.dom3DHost = true;
        }
        if (!gpuIsland) {
            child.gpuChildRenderer = 'gpu';
        }
        return child;
    }

    // This is a presentation attachment only: the ordinary TModel remains
    // the sole owner of its targets, lifecycle, children and DOM content.
    // A ParticleTModel ancestor owns the shared canvas and its drawable surface.
    static attachGpuSurface(parent, child, definition, renderer) {
        if (renderer !== 'gpu' || !(child instanceof TModel) ||
                child.targets?.renderer === 'gpu') {
            return child;
        }

        const owner = parent.gpuSurfaceOwner ??
            (typeof parent.registerTModelSurface === 'function' ? parent : undefined);
        if (!owner) {
            return child;
        }

        // Descendants continue to inherit the rendering preference, but keep
        // their own full TModel target execution and DOM element when needed.
        // Don't accidentally serialize a circular TModel -> GPU owner link.
        Object.defineProperty(child, 'gpuSurfaceOwner', {
            value: owner, writable: true, configurable: true, enumerable: false
        });
        if (Object.hasOwn(definition, 'backgroundColor') ||
                Object.hasOwn(definition, 'background') ||
                Object.hasOwn(definition, 'backgroundImage')) {
            owner.registerTModelSurface(child);
        }
        return child;
    }

    // All named children use this execution boundary, including asChild.
    // The existing GPU ParticleChild fast path remains for simple GPU groups.
    static addNamedChild(tmodel, key, definition) {
        const renderer = TargetExecutor.getRequestedChildRenderer(tmodel, definition, key);
        const activateGpu = typeof tmodel.addGpuActivatedChild === 'function' ? tmodel.addGpuActivatedChild :
            typeof tmodel.addGpuChildTree === 'function' && typeof tmodel.addActivatedChild === 'function' ?
                tmodel.addActivatedChild : undefined;
        if (renderer === 'gpu' && activateGpu &&
                !TargetExecutor.requiresFullTModel(definition, new WeakSet(), TargetExecutor.canUseGpu3D(tmodel))) {
            const oldRootCount = tmodel.gpuTreeRoots?.length ?? 0;
            try {
                return activateGpu.call(tmodel, key, definition);
            } catch (error) {
                if (error?.code !== 'GPU_COLLECTION_REQUIRES_TMODEL') {
                    throw error;
                }
                // Roll back only the logical GPU group created by this target.
                for (const root of [...(tmodel.gpuTreeRoots?.slice(oldRootCount) ?? [])]) {
                    tmodel.removeGpuLogicalChild(root);
                }
                const routed = TargetExecutor.preservePromotedCollection(
                    definition, error.collection, error.evaluated
                );
                const child = TargetExecutor.createRoutedTModel(tmodel, key, routed, renderer,
                    { forceFullLifecycle: true });
                tmodel.addChild(child);
                return TargetExecutor.attachGpuSurface(tmodel, child, routed, renderer);
            }
        }
        const child = TargetExecutor.createRoutedTModel(tmodel, key, definition, renderer);
        tmodel.addChild(child);
        return TargetExecutor.attachGpuSurface(tmodel, child, definition, renderer);
    }

    // Resolve dynamic children only AFTER their target's value() has executed.
    // Ordinary TModels retain target lifecycle; GPU-safe collections can form
    // GPU islands inside DOM-based parents without converting the whole tree.
    static addResolvedChild(tmodel, key, definition) {
        if (!TargetParser.isPlainObject(definition)) {
            return tmodel.addChild(definition);
        }
        const renderer = TargetExecutor.getRequestedChildRenderer(tmodel, definition, key);
        if (renderer === 'dom') {
            const type = definition.id || `${tmodel.oid}_`;
            return tmodel.addChild(TargetExecutor.createRoutedTModel(tmodel, type, definition, 'dom'));
        }
        if (typeof tmodel.addGpuActivatedChild === 'function' || typeof tmodel.addGpuChildTree === 'function') {
            return tmodel.addChild(definition);
        }
        const type = definition.id || `${tmodel.oid}_`;
        const child = TargetExecutor.createRoutedTModel(tmodel, type, definition, renderer);
        tmodel.addChild(child);
        TargetExecutor.attachGpuSurface(tmodel, child, definition, renderer);
        return tmodel;
    }

    static resolveTargetValue(tmodel, key, cycle) {
        const target = TargetUtil.getOwnTarget(tmodel.targets, key);
        if (!TUtil.isDefined(target)) {
            return;
        }
        if (cycle === undefined) {
            cycle = tmodel.getTargetCycle(key);
        }
        if (TargetParser.isIntervalTarget(target) && cycle === 1) {
            return;
        }

        const targetInitial = !TargetUtil.getOwnTarget(tmodel.targetValues, key) && TUtil.isDefined(target.initialValue)
            ? target.initialValue
            : undefined;

        const isExplodeChildren = TargetParser.isExplodeChildrenTarget(key);
        const hasInstances = !isExplodeChildren && target && typeof target === "object" && TUtil.isDefined(target.instances);
        const instances = hasInstances ? TargetParser.getTargetInstances(tmodel, key, target, cycle) : 1;
        const valueTarget = isExplodeChildren && typeof target?.value === "function" ? { ...target, value: {} } : target;


        let valueArray;

        if (hasInstances) {
            const values = new Array(instances);

            valueArray = TargetParser.getValueStepsCycles(tmodel, key, valueTarget, cycle, 0);
            values[0] = valueArray[0];
            valueArray[0] = values;

            const lastValues = tmodel.val(key);

            for (let instance = 1; instance < instances; instance++) {
                const lastValue = Array.isArray(lastValues) ? lastValues[instance] : lastValues;

                values[instance] = TargetParser.getInstanceTargetValue(tmodel, key, target, cycle, lastValue, instance);
            }
        } else {
            valueArray = TargetParser.getValueStepsCycles(tmodel, key, valueTarget, cycle);
        }
        
        const newValue    = valueArray[0];
        let newSteps    = valueArray[1] || 0;
        const newInterval = valueArray[2] || 0;     
        const newEasing   = valueArray[3];
        const newCycles   = valueArray[4] || 1;

        const targetValue = TargetUtil.ensureTargetValue(tmodel, key);

        if (!targetValue) {
            return;
        }
        if (tmodel.isTargetPassiveLoop(key)) {
            targetValue.passiveDesiredValue = newValue;
        }
        const easing = TUtil.isDefined(newEasing) ? newEasing : (TUtil.isDefined(tmodel.targets[key].easing) ? tmodel.targets[key].easing : undefined);
        let specialTarget;
        
        const renderer = hasInstances ? TargetExecutor.getRequestedChildRenderer(tmodel, target, key) : undefined;
        
        if (TargetParser.isIntervalTarget(newValue)) {
            TargetExecutor.assignSingleTarget(
                targetValue, 
                undefined, 
                targetInitial, 
                0, 
                2,
                newValue.interval,
                easing
            );
        } else if ((specialTarget = tmodel.handleSpecialTarget(key, newValue, { steps: newSteps, cycles: newCycles, interval: newInterval, easing }))) {
            const options = specialTarget === true ? {} : specialTarget;

            TargetExecutor.assignSingleTarget(
                targetValue,
                newValue,
                undefined,
                0,
                options.cycles ?? newCycles,
                options.interval ?? newInterval,
                options.easing ?? easing
            );  
        } else if (TargetParser.isChildTarget(key, newValue)) {
                        
            tmodel.addChild(newValue);
            
            TargetExecutor.assignSingleTarget(
                targetValue, 
                newValue,
                undefined, 
                0, 
                newCycles, 
                newInterval,
                easing
            );   


        } else if (TargetParser.isExplodeChildrenTarget(key)) {
            const definition = typeof target?.value === "function"
                ? {}
                : TargetParser.getExplodeChildrenDefinition(newValue === target ? undefined : newValue);

            if (typeof tmodel.createExplodeChildren !== "function") {
                throw new Error("explodeChildren requires a createExplodeChildren() implementation on the TModel.");
            }

            const result = tmodel.createExplodeChildren(key, definition, {
                renderer: target?.renderer ?? "gpu",
                steps: newSteps,
                cycles: newCycles,
                interval: newInterval,
                easing
            });

            if (result === false) {
                throw new Error("explodeChildren could not create its fragment children.");
            }

            const options = result && typeof result === "object" ? result : {};

            TargetExecutor.assignSingleTarget(
                targetValue,
                definition,
                undefined,
                options.steps ?? 0,
                options.cycles ?? newCycles,
                options.interval ?? newInterval,
                options.easing ?? easing
            );

        } else if (TargetParser.isChildrenTarget(key, newValue)) {
                        
            const values = Array.isArray(newValue) ? newValue : newValue ? [newValue] : [];

            values.forEach(child => TargetExecutor.addResolvedChild(tmodel, key, child));
            const result = tmodel.finalizeChildrenTarget(key, {
                steps: newSteps,
                cycles: newCycles,
                interval: newInterval,
                easing
            });

            const options = result && typeof result === "object" ? result : {};

            TargetExecutor.assignSingleTarget(
                targetValue,
                newValue,
                undefined,
                options.steps ?? 0,
                options.cycles ?? newCycles,
                options.interval ?? newInterval,
                options.easing ?? easing
            );
    

        } else if (hasInstances && (renderer === 'gpu' || renderer === 'dom' || renderer === 'auto') && Array.isArray(newValue) &&
                newValue.some(value => TargetParser.hasNestedChildren(value))) {
            // This collection needs a concrete backend. Preserve its previous
            // DOM default without turning every unmarked named node into DOM.
            const collectionRenderer = renderer === 'auto' ? 'dom' : renderer;
            const children = collectionRenderer === 'dom' ? newValue.map(value => TargetExecutor.forceDomDescendants(value)) : newValue;
            const host = TargetExecutor.createTModel(key, {
                isInFlow: false, x: 0, y: 0,
                width() { return this.parent.getWidth(); },
                height() { return this.parent.getHeight(); },
                onResize: ['width', 'height'],
                children: { renderer: collectionRenderer, value: children }
            });
            tmodel.addChild(host);
            TargetExecutor.assignSingleTarget(targetValue, newValue, undefined, 0, newCycles, newInterval, easing);

        } else if (TargetParser.isChildObjectTarget(key, tmodel.targets[key])) {

            // Respect the parent's GPU renderer unless this child overrides it.
            TargetExecutor.addNamedChild(tmodel, key, tmodel.targets[key]);

            const filteredValue = Object.fromEntries(
                Object.entries(newValue).filter(([k]) => !TargetData.excludedTargetKeys.has(k))
            );
                                  
            TargetExecutor.assignSingleTarget(
                targetValue, 
                filteredValue,
                undefined, 
                0, 
                newCycles, 
                newInterval,
                easing
            );
        } else if (targetValue.createChild || newValue?.asChild === true) {
            targetValue.createChild = false;

            if (!TargetParser.isPlainObject(newValue)) {
                throw new TypeError(`${key} must return a child definition object.`);
            }

            const definition = { ...newValue };
            delete definition.asChild;
            
            TargetExecutor.addNamedChild(tmodel, key, definition);

            TargetExecutor.assignSingleTarget(
                targetValue,
                newValue,
                undefined,
                0,
                newCycles,
                newInterval,
                easing
            );          
            
        } else if (TargetParser.isFetchTarget(key, newValue)) {
            TargetExecutor.assignSingleTarget(
                targetValue, 
                newValue, 
                undefined, 
                0, 
                newCycles, 
                newInterval,
                easing
            );
                
            getLoader().fetch(tmodel, newValue);

        } else if (TargetParser.isFetchImageTarget(key, newValue)) {            
            TargetExecutor.assignSingleTarget(
                targetValue, 
                newValue, 
                undefined, 
                0, 
                newCycles, 
                newInterval,
                easing
            ); 
    
            getLoader().fetchImage(tmodel, newValue);
    
        } else if (TargetParser.isListTarget(newValue)) {
            TargetExecutor.assignListTarget(tmodel, key, targetValue, newValue.list, newValue.list[0], newSteps, newInterval, easing, newCycles);
        } else {
            if (newSteps > 0 && !TUtil.areEqual(tmodel.val(key), newValue, tmodel.targets[key]?.deepEquality ?? false)) {
                tmodel.resetTargetStep(key);
            }         
            TargetExecutor.assignSingleTarget(targetValue, newValue, targetInitial, newSteps, newCycles, newInterval, easing);            
        }
    }

    static createTModel(key, targets) {
        key = key?.replace(/\${1,2}$/, '');
        return TModelFactory.create(key, targets, (type, targets) => new TModel(type, targets));
    }
}

export { TargetExecutor };