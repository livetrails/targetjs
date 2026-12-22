import { App, getLoader, getLocationManager, getManager } from "./App.js";
import { TUtil } from "./TUtil.js";
import { TargetData } from "./TargetData.js";

/**
 * It provides helper functions for target management, such as deriving the values for steps, intervals, and cycles from targets.
 */
class TargetUtil {
    
    static emptyValue() {
        return {
            value: undefined,
            actual: undefined,
            step: 0,
            steps: 0,
            cycle: 0,
            valuePointer: 0,
            cycles: 1,
            interval: 0,
            initialValue: undefined,
            scheduleTimeStamp: undefined,
            lastUpdate: 0,
            updateCount: 0,
            lastHandledUpdateCount: 0,
            completeCount: 0,
            completeTime: 0,
            executionCount: 0,
            visibleCompleteCount: 0,
            status: '',
            executionFlag: false,
            isImperative: false,
            originalTargetName: undefined,
            easing: undefined,
            creationTime: TUtil.now(),
            epoch: 0
        };
    }

    // A target can be inactive (_), imperative (+), or sequenced ($ or $$).
    // Check the decorated name too, before it becomes a key in another map.
    static isSafeTargetKey(key) {
        return typeof key === 'string' && !/^_?(?:__proto__|constructor|prototype)[+$]*$/.test(key);
    }

    static getOwnTarget(records, key) {
        if (!records || records === Object.prototype || !TargetUtil.isSafeTargetKey(key) || !Object.hasOwn(records, key)) {
            return;
        }

        const record = records[key];
        return record === Object.prototype ? undefined : record;
    }

    static ensureTargetValue(tmodel, key) {
        const values = tmodel.targetValues;
        if (!TargetUtil.isSafeTargetKey(key) || values === Object.prototype) {
            return;
        }
        const current = TargetUtil.getOwnTarget(values, key);
        if (current) {
            return current;
        }

        const value = TargetUtil.emptyValue();
        // Create an own data property even when the prototype defines a setter.
        Object.defineProperty(values, key, {
            value, writable: true, enumerable: true, configurable: true
        });
        return value;
    }

    static ensureChildTargetMap(maps, index) {
        if (!Number.isInteger(index) || index < 0) {
            return;
        }
        const current = Object.getOwnPropertyDescriptor(maps, index)?.value;
        if (current && current !== Object.prototype) {
            return current;
        }
        const map = Object.create(null);
        maps[index] = map;
        return map;
    }

    static getTargetName(name) {
        if (!name) {
            return;
        }
        let start = name.startsWith('_') ? 1 : 0;
        let end = name.length;
        while (end > start && name[end - 1] === '$') {
            end--;
        }
        if (name[end - 1] === '+') {
            end--;
        }
        return name.slice(start, end);
    }

    // Scope the synchronous execution context; nested calls restore their caller's context.
    static withContext(tmodel, key, run, callback) {
        const previousTargetName = TargetUtil.currentTargetName;
        const previousTModel = TargetUtil.currentTModel;
        const previousCallback = TargetUtil.currentCallback;

        TargetUtil.currentCallback = callback;
        TargetUtil.currentTargetName = key;
        TargetUtil.currentTModel = tmodel;

        try {
            return run();
        } finally {
            TargetUtil.currentTargetName = previousTargetName;
            TargetUtil.currentTModel = previousTModel;
            TargetUtil.currentCallback = previousCallback;
        }
    }

    static bindTarget(tmodel, key, prevKey, nextKey, keyIndex) {
        const target = TargetUtil.getOwnTarget(tmodel.targets, key);
        if (!target) {
            return;
        }
        
        const getPrevValue = () => {
            if (prevKey) {
                if (getLoader().getLoadingEntry(tmodel, prevKey)) {
                    return getLoader().getLoadingItemValue(tmodel, prevKey, key);
                } else {
                    return tmodel.targetValues[prevKey] ? tmodel.targetValues[prevKey].actual : tmodel.val(prevKey);
                }
            }
        };

        let lastPrevUpdateTime = prevKey !== undefined ? tmodel.getLastUpdate(prevKey) : undefined;

        const getPrevUpdateTime = () => prevKey !== undefined ? tmodel.getLastUpdate(prevKey) : undefined;

        const isPrevTargetUpdated = () => {
            const currentPrevUpdateTime = getPrevUpdateTime();
            if (lastPrevUpdateTime === undefined && currentPrevUpdateTime === undefined) {
                return false;
            }
            if (lastPrevUpdateTime === undefined && currentPrevUpdateTime !== undefined) {
                return true;
            }
            return currentPrevUpdateTime !== lastPrevUpdateTime;
        };

        target.originalTargetName = TargetUtil.currentTargetName;
        target.originalTModel = TargetUtil.currentTModel;

        const cleanKey = key.startsWith('_') ? key.slice(1) : key;

        const doesNextTargetUsePrevValue = nextKey && nextKey.endsWith('$') ? true : false;

        if (!target.activateNextTarget) {
            let nextTarget;
            if (doesNextTargetUsePrevValue) {
                nextTarget = nextKey;
            } else {
                const names = tmodel.originalTargetNames;
                for (let i = keyIndex + 1; i < names.length; i++) {
                    const name = names[i];
                    // A manually activated chain owns its own continuation.
                    if (!name.endsWith('$') && (name.startsWith('_') || tmodel.targets[name]?.active === false)) {
                        break;
                    }
                    if (name.endsWith("$$")) {
                        nextTarget = name;
                        break;
                    }
                }
            }
            if (nextTarget) {
                target.activateNextTarget = nextTarget;
            }
        }

        if (TargetData.allEventMap[TargetUtil.getTargetName(key)] &&
                (target.activateNextTarget || typeof target.onUpdate === 'function')) {
            target.eventBatchable = false;
        }

        Object.keys(target).forEach(method => {
            if (!TargetUtil.isSafeTargetKey(method)) {
                return;
            }
            const originalMethod = target[method];
            const sourceMethod = originalMethod?.__targetjsSource ?? originalMethod;
            const shouldWrap = method === 'value' || (typeof sourceMethod === 'function' && TargetData.isLifeCycleMethod(method));

            if (!shouldWrap) {
                return;
            }

            const wrappedMethod = function() {
                const invoke = () => {
                    this.key = cleanKey;
                    this.value = this.val(cleanKey);
                    this.prevTargetValue = getPrevValue();
                    this.isPrevTargetUpdated = isPrevTargetUpdated;

                    const result = typeof sourceMethod === 'function'
                        ? sourceMethod.apply(this, arguments)
                        : sourceMethod;

                    lastPrevUpdateTime = getPrevUpdateTime() ?? lastPrevUpdateTime;
                    return result;
                };

                return TargetData.lifecycleCoreSet.has(method) ? invoke() : TargetUtil.withContext(tmodel, key, invoke, method);
            };
            
            wrappedMethod.__targetjsSource = sourceMethod;
            target[method] = wrappedMethod;

        });
    }

    static shouldActivateNextTarget(tmodel, key, levelUp = 0, sideStep = 0, isImperative = false, mode = "complete",
            updatedTModel = tmodel, updatedKey = key) {
        if (levelUp > 4 || !tmodel) {
            return;
        }

        return TargetUtil.withContext(tmodel, key, () =>
            TargetUtil._shouldActivateNextTarget(tmodel, key, levelUp, sideStep, isImperative, mode, updatedTModel, updatedKey));
    }

    static _shouldActivateNextTarget(tmodel, key, levelUp = 0, sideStep = 0, isImperative = false, mode = "complete",
            updatedTModel = tmodel, updatedKey = key) {

        if (levelUp > 4 || !tmodel) {
            return;
        }

        const isUpdateMode = mode === "update";
        const isCompleteMode = !isUpdateMode;

        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        if (!targetValue) {
            return;
        }

        if (tmodel.isTargetImperative(key)) {
            const {originalTModel, originalTargetName} = targetValue;
            const originalValue = TargetUtil.getOwnTarget(originalTModel?.targetValues, originalTargetName);

            if (originalValue) {
                originalValue.updateCount++;
            }

            TargetUtil.shouldActivateNextTarget(originalTModel, originalTargetName, levelUp + 1, sideStep, true, "update", updatedTModel, updatedKey);

            if (isCompleteMode) {
                TargetUtil.cleanupTarget(tmodel, key);

                if (TargetUtil.isTargetFullyCompleted(tmodel, key)) {
                    TargetUtil.shouldActivateNextTarget(originalTModel, originalTargetName, levelUp + 1, sideStep, true, "complete", updatedTModel, updatedKey);
                }
            }
            return;
        }

        const target = TargetUtil.getOwnTarget(tmodel.targets, key);
        if (!target) {
            return;
        }

        const nextTarget = target.activateNextTarget;
        const isEndTrigger = nextTarget?.endsWith('$$') ?? false;
        const hasOnUpdate = typeof target.onUpdate === 'function';


        const hasUpdateTarget = !!nextTarget && nextTarget.endsWith('$') && !isEndTrigger;
        const hasUpdate = sideStep === 0 && targetValue.updateCount > (targetValue.lastHandledUpdateCount ?? 0);

        if (hasOnUpdate && !hasUpdateTarget && hasUpdate) {
            targetValue.lastHandledUpdateCount = targetValue.updateCount;
            TargetUtil.fireOnUpdate(tmodel, key, updatedTModel, updatedKey);
        }

        const isSingleFetchTarget = nextTarget?.endsWith('$') && !isEndTrigger;
        const loadingEntry = isSingleFetchTarget ? getLoader().getLoadingEntry(tmodel, key) : undefined;
        const hasBufferedResults = !!loadingEntry && loadingEntry.activeIndex < loadingEntry.entryCount;
        const fetchAction = TargetUtil.hasFetchAction(tmodel, key) || hasBufferedResults;

        if (isUpdateMode && isEndTrigger) {
            return;
        }

        let nextTargetActivated = false;
        let canActivate = false;

        if (nextTarget) {
            const waitingForDom = TargetData.requiresDom(TargetUtil.getTargetName(nextTarget)) && !tmodel.hasDom();

            if (isEndTrigger) {
                // onComplete may start more work. Register it before deciding
                // whether the deferred target can run, including on a retry.
                if (!targetValue.onCompleteFired && typeof target.onComplete === 'function' &&
                        tmodel.isTargetDone(key) && TargetUtil.isTargetFullyCompleted(tmodel, key)) {
                    TargetUtil.cleanupVisibleComplete(tmodel, key);
                    TargetUtil.fireOnComplete(tmodel, key, target, targetValue);
                }
                const lastTriggeredCount = TargetUtil.getTriggeredByCompleteCount(tmodel, nextTarget, key);
                if (targetValue.completeCount > lastTriggeredCount) {
                    canActivate = true;
                }
            } else if (fetchAction && isSingleFetchTarget) {
                canActivate = getLoader().isNextLoadingItemSuccessful(tmodel, key);
            } else {
                canActivate = hasUpdate;
            }

            if ((!isEndTrigger && sideStep === 0 && canActivate) ||
                    (isEndTrigger && canActivate)) {

                const prevOk = isEndTrigger ? TargetUtil.arePreviousTargetsComplete(tmodel, nextTarget) : false;
                
                if (isEndTrigger) {
                    const nextValue = TargetUtil.ensureTargetValue(tmodel, nextTarget);
                    if (!nextValue) {
                        return;
                    }
                    nextValue.previousTargetsStatus = prevOk;
                }

                if (waitingForDom) {
                    TargetUtil.markPendingTargets(tmodel, key);

                } else if (fetchAction) {
                    if (isEndTrigger) {
                        if (prevOk === true) {
                            const activated = TargetUtil.activateTargetOnce(tmodel, nextTarget);

                            if (activated) {
                                nextTargetActivated = true;
                                TargetUtil.clearPendingTargetsForNextTarget(tmodel, nextTarget);
                            }
                        } else {
                            TargetUtil.markPendingTargets(tmodel, key);
                        }
                    } else {
                        if (!tmodel.targetValues[nextTarget]?.loadingSourceKey && tmodel.canTargetBeActivated(nextTarget) &&
                                getLoader().isNextLoadingItemSuccessful(tmodel, key)) {
                            TargetUtil.activateTarget(tmodel, nextTarget);
                            nextTargetActivated = true;
                        }
                    }

                } else if (isEndTrigger) {
                    if (prevOk === true) {
                        TargetUtil.activateTarget(tmodel, nextTarget);
                        nextTargetActivated = true;
                        TargetUtil.clearPendingTargetsForNextTarget(tmodel, nextTarget);
                    } else {
                        TargetUtil.markPendingTargets(tmodel, key);
                    }

                } else {
                    if (tmodel.canTargetBeActivated(nextTarget)) {
                        TargetUtil.activateTarget(tmodel, nextTarget);
                        nextTargetActivated = true;
                    }
                }
            } else if (isCompleteMode && tmodel.isTargetDone(nextTarget)) {
                TargetUtil.cleanupTarget(tmodel, nextTarget);
            }
        }

        if (nextTargetActivated) {
            TargetUtil.selectLoadingResult(tmodel, key, nextTarget);

            if (!isEndTrigger) {
                targetValue.lastHandledUpdateCount = targetValue.updateCount;

                if (hasOnUpdate) {
                    TargetUtil.fireOnUpdate(tmodel, key, updatedTModel, updatedKey);
                }
            } else {
                TargetUtil.snapshotTriggeredByCompleteCounts(tmodel, nextTarget);
            }
        }

        let caughtUp = false;

        if (isEndTrigger && nextTarget) {
            const lastTriggeredCount = TargetUtil.getTriggeredByCompleteCount(tmodel, nextTarget, key);
            caughtUp = targetValue.completeCount <= lastTriggeredCount;
        }

        if (!nextTargetActivated && isCompleteMode) {
            if (nextTarget && caughtUp && !fetchAction) {
                TargetUtil.shouldActivateNextTarget(tmodel, nextTarget, levelUp, sideStep + 1, isImperative, "complete", updatedTModel, updatedKey);
            } else if (!nextTarget) {
                const { originalTModel, originalTargetName } = target;

                if (originalTModel && originalTargetName) {
                    const completionScope = originalTModel.targets[originalTargetName]?.completionScope ?? "all";

                    if (completionScope !== "none" && TargetUtil.isTModelComplete(tmodel, completionScope)) {
                        TargetUtil.shouldActivateNextTarget(originalTModel, originalTargetName, levelUp + 1, sideStep, isImperative, "complete", updatedTModel, updatedKey);
                    }
                }
            }
        }

        if (isCompleteMode) {
            TargetUtil.cleanupTarget(tmodel, key);
        }
    }

    static selectLoadingResult(tmodel, sourceKey, nextTarget) {
        const loader = getLoader();
        const entry = loader.getLoadingEntry(tmodel, sourceKey);
        const results = tmodel.val(TUtil.getLoadTargetName(sourceKey));
        
        if (!entry || !Array.isArray(results)) {
            return;
        }
        
        const nextValue = TargetUtil.getOwnTarget(tmodel.targetValues, nextTarget);
        if (!nextValue) {
            return;
        }
        nextValue.loadingSourceKey = sourceKey;
        
        if (nextTarget.endsWith('$$')) {
            nextValue.loadingResult = loader.isBatchRequest(tmodel, sourceKey) ? tmodel.val(sourceKey) : results.slice();
            entry.accessIndex = entry.entryCount;
        } else {
            
            nextValue.loadingResult = results[entry.activeIndex++];
            entry.accessIndex = Math.max(entry.accessIndex, entry.activeIndex);

            tmodel.val(sourceKey, nextValue.loadingResult);
            TUtil.handleValueChange(tmodel, sourceKey);
        }
    }

    static fireOnUpdate(tmodel, key, updatedTModel = tmodel, updatedKey = key) {
        const target = TargetUtil.getOwnTarget(tmodel.targets, key);

        if (typeof target?.onUpdate === 'function') {
            target.onUpdate.call(tmodel, updatedTModel, updatedKey);

            tmodel.setTargetMethodName(key, 'onUpdate');
        }
    }

    static markPendingTargets(tmodel, key) {
        (tmodel.pendingTargets ||= new Set()).add(key);
    }

    static clearPendingTarget(tmodel, key) {
        const pending = tmodel.pendingTargets;

        if (!pending) {
            return;
        }

        pending.delete(key);

        if (pending.size === 0) {
            tmodel.pendingTargets = undefined;
        }
    }

    static clearPendingTargetsForNextTarget(tmodel, nextTarget) {
        const pending = tmodel.pendingTargets;

        if (!pending) {
            return;
        }

        for (const key of [...pending]) {
            if (tmodel.targets[key]?.activateNextTarget === nextTarget) {
                pending.delete(key);
            }
        }

        if (pending.size === 0) {
            tmodel.pendingTargets = undefined;
        }
    }

    // Stage 7: lightweight children use the same TargetUtil completion
    // boundary as full TModels. The compact state stays on ParticleTModel;
    // this class alone decides when a GPU child has completed and when its
    // originating TModel should be notified.
    static markCompiledChildPending(tmodel, state) {
        if (!state) {
            return false;
        }
        const key = state.originalTargetName;
        const counts = tmodel.pendingGpuChildRuntimeCounts ??= {};
        counts[key] = (counts[key] || 0) + 1;
        return true;
    }

    static reactivateCompiledChild(tmodel, state) {
        if (!state || !state.done) {
            return false;
        }
        state.done = false;
        TargetUtil.markCompiledChildPending(tmodel, state);
        return true;
    }

    static hasPendingCompiledChildren(runtime, key, completionScope = "all") {
        if (completionScope === "none") {
            return false;
        }

        // A positive count proves that at least one child is pending. Avoid
        // scanning thousands of particles on every completion check. Visible
        // completion must scan, since a pending child may be offscreen.
        if (completionScope === "all") {
            const counts = runtime.tmodel.pendingGpuChildRuntimeCounts;
            if (key !== undefined && (counts?.[key] || 0) > 0) {
                return true;
            }
            if (key === undefined && counts &&
                    Object.values(counts).some(count => count > 0)) {
                return true;
            }
        }

        return runtime.tmodel.childRuntimeStates.some((state, index) => {
            if (!state || (key !== undefined && state.originalTargetName !== key)) {
                return false;
            }
            if (completionScope === "visible" &&
                    TargetUtil.shouldIgnoreChildForCompletion(runtime.tmodel.childHandles[index], "visible")) {
                return false;
            }
            return !state.renderReady || !state.done ||
                Object.keys(runtime.activeTargets[index] || {}).length > 0;
        });
    }

    static completeCompiledChild(runtime, index) {
        if (runtime.disposed) {
            return false;
        }
        const tmodel = runtime.tmodel;
        const state = tmodel.childRuntimeStates[index];
        if (!state || state.done) {
            return false;
        }
        state.done = true;
        state.started = false;

        const key = state.originalTargetName;
        const counts = tmodel.pendingGpuChildRuntimeCounts;
        const remaining = Math.max(0, (counts[key] || 0) - 1);
        if (remaining > 0) {
            counts[key] = remaining;
        } else {
            delete counts[key];
        }
        runtime.queueOriginalCompletion(key);
        return true;
    }

    static completeCompiledChildIfReady(runtime, index) {
        const state = runtime.tmodel.childRuntimeStates[index];
        if (!state || state.done || !state.mainFinished ||
                Object.values(state.loopTargets || {}).some(Boolean) ||
                Object.keys(runtime.activeTargets[index] || {}).length > 0) {
            return false;
        }
        return TargetUtil.completeCompiledChild(runtime, index);
    }

    static finishCompiledMainProgram(runtime, index, state) {
        // The child may have moved while one of its targets was awaiting.
        const states = runtime.tmodel.childRuntimeStates;
        if (!state || state === Object.prototype || runtime.disposed) {
            return false;
        }
        if (!Number.isInteger(index) || states[index] !== state) {
            index = states.indexOf(state);
        }
        const current = Object.getOwnPropertyDescriptor(states, index)?.value;
        if (index < 0 || current !== state || current.cancelled) {
            return false;
        }
        current.started = false;
        current.mainFinished = true;
        delete current.overriddenMainTargets;
        return runtime.completeIfReady(index);
    }

    // Stage 6: the lightweight child has no DOM and cannot run the entire
    // TModel completion pipeline. Keep its owner/status checks here, then use
    // the normal TargetUtil notification on the original TModel.
    static finalizeCompiledImperative(runtime, child, imperativeKey, owner, completed) {
        if (runtime.disposed || !child ||
                child.targetValues[imperativeKey] !== owner || owner.runtimeCompletionHandled) {
            return false;
        }

        owner.runtimeCompletionHandled = true;
        owner.status = completed ? 'done' : 'cancelled';
        child.removeFromUpdatingTargets(imperativeKey);

        if (completed) {
            runtime.queueImperativeCompletion(owner.originalTModel, owner.originalTargetName);
        }
        return true;
    }

    static notifyCompiledImperativeUpdate(child, imperativeKey, updatedKey) {
        TargetUtil.shouldActivateNextTarget(
            child, imperativeKey, 0, 0, true, 'update', child, updatedKey
        );
    }

    static notifyCompiledImperativeCompletions(completions) {
        for (const [tmodel, targets] of completions) {
            for (const key of targets) {
                TargetUtil.shouldActivateNextTarget(tmodel, key, 1, 0, true, 'complete');
            }
        }
    }

    static finishCompiledActivation(runtime, state, activeTargets, activationId) {
        if (runtime.disposed || !TargetUtil.isSafeTargetKey(activationId)) {
            return;
        }

        const index = runtime.tmodel.childRuntimeStates.indexOf(state);
        if (index >= 0) {
            // A late completion must still belong to the child's own activation map.
            const current = Object.getOwnPropertyDescriptor(runtime.activeTargets, index)?.value;
            if (current && current === activeTargets && current !== Object.prototype) {
                delete current[activationId];
                runtime.completeIfReady(index);
            }
        }
        TargetUtil.cleanupVisibleComplete(runtime.tmodel, state.originalTargetName);
    }

    static completeCompiledOriginalTarget(tmodel, key) {
        if (!tmodel.isTargetDone(key) || tmodel.isTargetTreeComplete(key) !== true) {
            return false;
        }

        TargetUtil.cleanupTarget(tmodel, key);
        TargetUtil.shouldActivateNextTarget(tmodel, key);
        return true;
    }

    static fireOnComplete(tmodel, key, target, targetValue) {
        if (!targetValue.onCompleteFired) {
            targetValue.onCompleteFired = true;

            if (typeof target?.onComplete === 'function') {
                target.onComplete.call(tmodel);
                tmodel.setTargetMethodName(key, 'onComplete');
            }
        }
    }

    static cleanupTarget(tmodel, key) {
        TargetUtil.cleanupVisibleComplete(tmodel, key);

        const cannotBeCleaned = tmodel.isTargetComplete(key) || !TargetUtil.isTargetFullyCompleted(tmodel, key);
   
        if (cannotBeCleaned) {
            return false;
        }

        const target = TargetUtil.getOwnTarget(tmodel.targets, key);
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);

        if (!targetValue) {
            return false;
        }
        TargetUtil.fireOnComplete(tmodel, key, target, targetValue);

        if (!TargetUtil.isTargetFullyCompleted(tmodel, key)) {
            return false;
        }

        tmodel.setTargetComplete(key);

        if (TargetUtil.hasFetchAction(tmodel, key) && getLoader().isLoadingSuccessful(tmodel, key)) {

            const index = tmodel.fetchActionTargetList.indexOf(key);

            if (index >= 0) {
                tmodel.fetchActionTargetList.splice(index, 1);
            }
        }

        TargetUtil.bubbleInvokerCompletion(tmodel, key);

        const currentValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        const sourceKey = currentValue?.loadingSourceKey;

        if (sourceKey) {
            delete currentValue.loadingSourceKey;
            delete currentValue.loadingResult;
            TargetUtil.shouldActivateNextTarget(tmodel, sourceKey, 0, 0, false, "update");
        }

        return true;
    }

    static cleanupVisibleComplete(tmodel, key, target = TargetUtil.getOwnTarget(tmodel.targets, key)) {
        if (!target || typeof target.onVisibleComplete !== "function") {
            return false;
        }

        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);

        if (!targetValue) {
            return false;
        }

        if (TargetUtil.isTargetTreeComplete(tmodel, key, 'visible') !== true) {
            return false;
        }

        const signature = TargetUtil.getVisibleCompletionSignature(tmodel);

        if (targetValue.visibleCompleteSignature === signature) {
            return false;
        }

        targetValue.visibleCompleteSignature = signature;

        target.onVisibleComplete.call(tmodel);
        tmodel.setTargetMethodName(key, "onVisibleComplete");

        return true;
    }

    static getVisibleCompletionSignature(tmodel) {
        return tmodel.visibleChildren.map(child => child.oid).sort().join('|');
    }

    static bubbleInvokerCompletion(tmodel, key, visited = new Set(), cleaned = new Set(), levelUp = 0) {
        if (!tmodel || !key) {
            return;
        }

        const sig = `${tmodel.oid}:${key}`;
        if (visited.has(sig) || levelUp > 4) {
            return;
        }

        visited.add(sig);

        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        if (!targetValue) {
            return;
        }

        const tryCleanupAndBubble = (m, t) => {
            if (!m || !t) {
                return;
            }

            const cSig = `${m.oid}:${t}`;
            if (!cleaned.has(cSig)) {
                cleaned.add(cSig);
                TargetUtil.cleanupTarget(m, t);
            }

            TargetUtil.bubbleInvokerCompletion(m, t, visited, cleaned, levelUp + 1);
        };

        tryCleanupAndBubble(targetValue.originalTModel, targetValue.originalTargetName);

        const { originalTModel, originalTargetName } = TargetUtil.getOriginalNames(tmodel, key);

        const invokerTModel = targetValue.invokerTModel;
        const invokerTargetName = targetValue.invokerTargetName;

        if (invokerTModel && invokerTargetName) {
            TargetUtil.cleanupTarget(invokerTModel, invokerTargetName);
        }

        if (originalTModel && originalTargetName && (originalTModel !== invokerTModel || originalTargetName !== invokerTargetName)) {
            TargetUtil.cleanupTarget(originalTModel, originalTargetName);
        }
    }

    static getTriggeredByCompleteCount(tmodel, nextTarget, key) {
        return tmodel.targetValues[nextTarget]?.triggeredByCompleteCountMap?.get(key) ?? 0;
    }

    static snapshotTriggeredByCompleteCounts(tmodel, nextTarget) {
        const nextTargetValue = TargetUtil.ensureTargetValue(tmodel, nextTarget);
        if (!nextTargetValue) {
            return;
        }

        const map = nextTargetValue.triggeredByCompleteCountMap ||= new Map();

        const nextIndex = tmodel.functionTargetNames.indexOf(nextTarget);

        if (nextIndex < 0) {
            return;
        }

        for (let i = 0; i < nextIndex; i++) {
            const previousKey = tmodel.functionTargetNames[i];
            const previousTarget = tmodel.targets[previousKey];

            if (previousTarget?.activateNextTarget !== nextTarget) {
                continue;
            }

            const completeCount = tmodel.targetValues[previousKey]?.completeCount ?? 0;

            map.set(previousKey, completeCount);
        }
    }

    static activateTargetOnce(tmodel, nextTarget) {
        const nextTargetValue = TargetUtil.ensureTargetValue(tmodel, nextTarget);
        if (!nextTargetValue) {
            return false;
        }
        const last = nextTargetValue.activationTime ?? 0;
        if (last > 0 && last >= tmodel.getLastUpdate(nextTarget) &&
                !tmodel.isTargetComplete(nextTarget)) {
            return false;
        }

        nextTargetValue.activationTime = tmodel.getLastUpdate(nextTarget) + 0.001;
        tmodel.activateTarget(nextTarget);

        return true;
    }

    static activateTarget(tmodel, key) {
        tmodel.activateTarget(key);
    }

    static isTModelComplete(tmodel, completionScope = "all") {
        if (completionScope === "visible" && TargetUtil.shouldIgnoreChildForCompletion(tmodel, "visible")) {
            return true;
        }
        
        if (TargetUtil.hasPendingCompletionCallbacks(tmodel)) {
            return false;
        }
        
        const img = tmodel.$dom?.element;

        if (img?.tagName === 'IMG' && img.hasAttribute('src') && !img.complete) {
            return false;
        }

        if (tmodel.particleRuntime?.hasPendingAny(completionScope)) {
            return false;
        }

        const state = tmodel.state();

        const pendingStyles = !tmodel.isLightweightChild && TargetUtil.hasPendingStyles(tmodel);
        const needsReattach = !tmodel.isLightweightChild && tmodel.needsReattach();

        if (completionScope === "visible") {

            return TargetUtil.hasCompletedDom(tmodel)
                    && !(state.updatingTargetList?.length)
                    && !(state.activeTargetList?.length)
                    && !tmodel.hasAnimatingTargets()
                    && TargetUtil.isFetchingComplete(tmodel)
                    && TargetUtil.getUpdatingChildren(tmodel, undefined, "visible").size === 0
                    && TargetUtil.getActiveChildren(tmodel, "visible").size === 0
                    && !(state.lastChildrenUpdate?.deletions?.length)
                    && !(state.lastChildrenUpdate?.additions?.length)
                    && !tmodel.noDomUpdatingTargets
                    && !tmodel.pendingTargets
                    && !pendingStyles
                    && !needsReattach;
        }

        return TargetUtil.hasCompletedDom(tmodel)
                && !(state.updatingTargetList?.length)
                && !(state.activeTargetList?.length)
                && !tmodel.hasAnimatingTargets()
                && TargetUtil.isFetchingComplete(tmodel)
                && !tmodel.hasAnimatingChildren()
                && !tmodel.hasUpdatingChildren()
                && !tmodel.hasActiveChildren()
                && !(state.lastChildrenUpdate?.deletions?.length)
                && !(state.lastChildrenUpdate?.additions?.length)
                && !tmodel.noDomUpdatingTargets
                && !tmodel.pendingTargets
                && !pendingStyles
                && !needsReattach;
    }

    static getCompletionBlockers(tmodel, completionScope = "all") {
        const visible = completionScope === "visible";

        if (visible && TargetUtil.shouldIgnoreChildForCompletion(tmodel, "visible")) {
            return [];
        }

        const state = tmodel.state();
        const blockers = [];

        const add = (name, value) => {
            if (value && (!Array.isArray(value) || value.length > 0)) {
                blockers.push({ name, value });
            }
        };

        const list = value => {
            if (!value) {
                return [];
            }

            if (value instanceof Set) {
                return [...value];
            }

            if (value instanceof Map) {
                return [...value.keys()];
            }

            return Array.isArray(value) ? value : [value];
        };

        add("waitingForDom", !tmodel.isLightweightChild && getManager().shouldHaveDom(tmodel) && !tmodel.hasDom());
        add("updatingTargetList", list(state.updatingTargetList));
        add("activeTargetList", list(state.activeTargetList));
        add("animatingTargets", tmodel.hasAnimatingTargets() ? list(tmodel.animatingMap) : []);
        add("fetching", !TargetUtil.isFetchingComplete(tmodel));

        if (visible) {
            add("updatingChildren", [...TargetUtil.getUpdatingChildren(tmodel, undefined, "visible").keys()]);
            add("activeChildren", [...TargetUtil.getActiveChildren(tmodel, "visible").keys()]);
        } else {
            add("animatingChildren", tmodel.hasAnimatingChildren());
            add("updatingChildren", tmodel.hasUpdatingChildren() ? list(tmodel.updatingChildrenMap) : []);
            add("activeChildren", tmodel.hasActiveChildren() ? list(tmodel.activeChildrenMap) : []);
        }

        add("deletedChildren", list(state.lastChildrenUpdate?.deletions));
        add("addedChildren", list(state.lastChildrenUpdate?.additions));
        add("noDomUpdatingTargets", list(tmodel.noDomUpdatingTargets));
        add("pendingTargets", list(tmodel.pendingTargets));

        if (tmodel.hasDom()) {
            add("styleTargetMap", list(tmodel.styleTargetMap));
            add("asyncStyleTargetMap", list(tmodel.asyncStyleTargetMap));
        }

        add("needsReattach", tmodel.needsReattach());

        return blockers;
    }

    static hasPendingStyles(tmodel) {
        return tmodel.hasDom() && (tmodel.styleTargetMap?.size > 0 || tmodel.asyncStyleTargetMap?.size > 0);
    }

    static isFetchingComplete(tmodel) {
        const state = tmodel.state();

        const list = state.fetchActionTargetList;
        if (!list) {
            return true;
        }

        for (const key of list) {
            if (!getLoader().isLoadingSuccessful(tmodel, key)) {
                return false;
            }
        }

        return true;
    }

    // The caller's scope controls waiting. Its animations stay tracked until they finish.
    static hasBlockingImperativeTargets(tmodel, key) {
        return tmodel.targets[key]?.completionScope !== 'none' && tmodel.hasUpdatingImperativeTargets(key);
    }

    static isTargetFullyCompleted(tmodel, key) {
        let result = !tmodel.isTargetUpdating(key) && (tmodel.isTargetTreeComplete(key) === true);

        if (result && !tmodel.isTargetImperative(key)) {
            result = !TargetUtil.hasBlockingImperativeTargets(tmodel, key);
        }

        if (result && key.endsWith('$$')) {
            result = TargetUtil.arePreviousTargetsComplete(tmodel, key) === true;
        }

        return result;
    }

    static arePreviousTargetsComplete(tmodel, key) {
        const keyIndex = tmodel.functionTargetNames.findIndex(name => key === name);

        if (TargetUtil.hasPendingStyles(tmodel)) {
            return "pending styles";
        }

        for (var i = keyIndex - 1; i >= 0; i--) {
            var targetName = tmodel.functionTargetNames[i];

            if (tmodel.isTargetImperative(targetName)) {
                continue;
            }

            const nextTarget = tmodel.targets[targetName]?.activateNextTarget;

            if (nextTarget?.endsWith('$') && !nextTarget.endsWith('$$')) {
                const loading = getLoader().getLoadingEntry(tmodel, targetName);

                if (loading && loading.activeIndex < loading.entryCount) {
                    return "pending loading results";
                }
            }

            if (tmodel.isTargetComplete(targetName)) {
                continue;
            }

            if (tmodel.activeTargetMap[targetName]) {
                return "activated targets";
            }
            
            if (TargetUtil.hasBlockingImperativeTargets(tmodel, targetName)) {
                return  tmodel.oid + "." + targetName + ": " + tmodel.getUpdatingImperativeTargets(targetName);
            }

            if (tmodel.isTargetTreeComplete(targetName) !== true) {
                const completionScope = tmodel.targets[targetName].completionScope ?? "all";
                const reason = TargetUtil.isTargetTreeComplete(tmodel, targetName);
                const activeChildren = [...TargetUtil.getActiveChildren(tmodel, completionScope).keys()];
                const updatingChildren = [...TargetUtil.getUpdatingChildren(tmodel, targetName, completionScope).keys()];

                return `${tmodel.oid}.${targetName}: ${reason}; active=[${activeChildren.join(", ")}]; updating=[${updatingChildren.join(", ")}]`;
            }
        }
        return true;
    }

    static isTargetTreeComplete(tmodel, key, completionScopeOverride) {

        const target = TargetUtil.getOwnTarget(tmodel.targets, key);
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        const childAction = targetValue?.childAction;

        if (target) {
            const completionScope = completionScopeOverride ?? target.completionScope;

            if (tmodel.particleRuntime?.hasPending(key, completionScope ?? "all")) {
                return "pending GPU children";
            }

            const targetType = typeof target.value;

            if (TargetData.controlTargetMap[key]) {
                return true;
            }
                      
            const img = tmodel.$dom?.element;
            if (img?.tagName === 'IMG' && img.hasAttribute('src') && !img.complete) {
                return 'image loading';
            }

            if (!TargetUtil.hasFetchAction(tmodel, key) && (targetType === 'string' || targetType === 'number' || targetType === 'boolean')) {
                return true;
            }

            if (tmodel.needsReattach()) {
                return "needs Reattach";
            }

            if (!TargetUtil.hasCompletedDom(tmodel)) {
                return "no dom";
            }
            
            if (!tmodel.isTargetComplete(key) && !tmodel.isTargetDone(key)) {
                return 'not done';
            }

            let children;
            if (childAction?.length > 0 && (children = TargetUtil.getUpdatingChildren(tmodel, key, completionScope)).size > 0) {
                return "updating children: " + [...children.keys()].join(", ");
            }

            if (childAction?.length > 0 && (children = TargetUtil.getActiveChildren(tmodel, completionScope)).size > 0) {
                return "active children: " + [...children.keys()].join(", ");
            }

            if (childAction?.length > 0 && (children = TargetUtil.areTargetChildrenComplete(childAction, completionScope)) !== true) {
                return "incomplete children: " + children;
            }

            if (TargetUtil.hasFetchAction(tmodel, key) &&
                    !getLoader().isLoadingSuccessful(tmodel, key)) {
                return 'incomplete loading';
            }

            if (tmodel.particleRuntime?.hasPending(key, completionScope)) {
                return "pending GPU children";
            }
        }

        return true;
    }
    
    static hasCompletedDom(tmodel) {
        return tmodel.isLightweightChild || tmodel.hasDom() ||!getManager().shouldHaveDom(tmodel);
    }
    
    static areTargetChildrenComplete(children, completionScope = 'all') {
        if (!children) {
            return true;
        }

        for (const child of children) {
            if (!child) {
                continue;
            }

            if (completionScope === 'visible' &&
                    !child.isLightweightChild &&
                    !TUtil.isDefined(child.val('isVisible')) &&
                    child.visibilityStatus?.isVisible === undefined) {
                return "visibility not calculated";
            }

            if (TargetUtil.shouldIgnoreChildForCompletion(child, completionScope)) {
                continue;
            }

            if (child.exists() && !TargetUtil.isTModelComplete(child, completionScope)) {
                return child.oid;
            }

            if (child.hasChildren()) {
                const result = TargetUtil.areTargetChildrenComplete(child.getChildren(), completionScope);

                if (result !== true) {
                    return result;
                }
            }
        }

        return true;
    }

    static getUpdatingChildren(tmodel, originalTargetName, completionScope = "all") {
        const childrenMap = new Map();

        const children = [
            ...(tmodel.updatingChildrenMap?.values() ?? []),
            ...(tmodel.animatingChildrenMap?.values() ?? [])
        ];

        children.forEach(child => {
            if (TargetUtil.shouldIgnoreChildForCompletion(child, completionScope)) {
                return;
            }

            const updatingList = [
                ...(child.updatingTargetList ?? []),
                ...(child.animatingMap ? [...child.animatingMap.keys()] : []),
                ...(child.noDomUpdatingTargets ?? [])
            ];

            for (const target of updatingList) {

                if (child.targetValues[target]?.snapAnimation) {
                    continue;
                }

                if (child.isTargetImperative(target)) {
                    const imperativeOriginalTarget = child.targetValues[target]?.originalTargetName;
                    if (imperativeOriginalTarget === originalTargetName) {
                        childrenMap.set(child.oid, child);
                    } else if (imperativeOriginalTarget) {

                        const originalTModel = child.targetValues[target]?.originalTModel;

                        if (originalTModel.targets[imperativeOriginalTarget]?.originalTargetName === originalTargetName) {
                            childrenMap.set(child.oid, child);
                        }
                    }
                } else if (child.targets[target]?.invokerTargetName === originalTargetName) {
                    childrenMap.set(child.oid, child);
                }
            }
        });

        return childrenMap;
    }

    static hasVisibleActiveChild(tmodel) {
        if (TargetUtil.shouldIgnoreChildForCompletion(tmodel, "visible")) {
            return false;
        }

        if (tmodel.activeTargetList?.length > 0) {
            return true;
        }

        for (const child of tmodel.getChildren?.() ?? []) {
            if (TargetUtil.hasVisibleActiveChild(child)) {
                return true;
            }
        }

        return false;
    }

    static getActiveChildren(tmodel, completionScope = 'all') {
        const childrenMap = new Map();
        const children = [ ...(tmodel.activeChildrenMap?.values() ?? []) ];

        children.forEach(child => {
            if (completionScope === "visible") {
                if (TargetUtil.hasVisibleActiveChild(child)) {
                    childrenMap.set(child.oid, child);
                }

                return;
            }

            if (TargetUtil.shouldIgnoreChildForCompletion(child, completionScope)) {
                return;
            }

            if (child.activeTargetList.length) {
                childrenMap.set(child.oid, child);
            }
        });

        return childrenMap;
    }

    static shouldIgnoreChildForCompletion(child, completionScope) {

        if (child && typeof child.exists !== "function") {
            console.warn("Invalid child reference", JSON.stringify(child));
            return true;
        }

        if (!child || !child.exists()) {
            return true;
        }

        if (completionScope === "none") {
            return true;
        }

        if (completionScope === "visible") {
            return child.isVisible() !== true;
        }

        return false;
    }

    static activateSingleTarget(tmodel, targetName) {
        if (tmodel.targets[targetName] && tmodel.canTargetBeActivated(targetName)) {
            if (tmodel.isTargetEnabled(targetName)) {
                tmodel.activateTarget(targetName);
            } else {
                tmodel.addToActiveTargets(targetName);
            }
        }
    }

    static markTargetChildAction(tmodel, key, child, action) {
        const target = TargetUtil.getOwnTarget(tmodel?.targets, key);
        if (!child || !target || typeof target !== "object" || !TargetUtil.isSafeTargetKey(action)) {
            return;
        }

        const targetValue = TargetUtil.ensureTargetValue(tmodel, key);

        if (!targetValue) {
            return;
        }
        const children = targetValue[action] ??= [];

        if (!children.includes(child)) {
            children.push(child);
        }
    }

    static markChildAction(tmodel, key, child) {
        TargetUtil.markTargetChildAction(tmodel, key, child, "childAction");
    }

    static markFetchAction(tmodel) {
        const key = TargetUtil.currentTargetName;

        if (!tmodel?.targets[key]) {
            return;
        }

        if (!tmodel.fetchActionTargetList.includes(key)) {
            tmodel.fetchActionTargetList.push(key);
        }
    }

    static hasFetchAction(tmodel, key) {
        return tmodel.fetchActionTargetList.includes(key);
    }

    static wrapTarget(tmodel, target, key) {
        if (TargetUtil.isSafeTargetKey(key) && !TargetData.controlTargetMap[key]) {
            tmodel.targets[key] = {
                value: target,
                originalTargetName: TargetUtil.currentTargetName,
                originalTModel: TargetUtil.currentTModel
            };
            target = tmodel.targets[key];
        }

        return target;
    }

    static releaseChildReferences(parent, removed) {
        // When the last child leaves, layout can skip the now-empty
        // container. Its previous frame must not keep that child alive.
        if (parent.viewport?.currentChild && removed(parent.viewport.currentChild)) {
            parent.viewport.setCurrentChild(undefined);
        }
        const visible = parent.visibleChildren;
        let count = 0;
        for (const child of visible) {
            if (!removed(child)) { visible[count++] = child; }
        }
        visible.length = count;
        for (const target of Object.values(parent.targetValues)) {
            if (target?.childAction?.length) {
                target.childAction = target.childAction.filter(child => !removed(child));
            }
        }
    }

    static resetBeforeDeletion(tmodel) {
        // Cancel before clearing the keys used to find the browser animation.
        if (tmodel.hasAnimatingTargets()) {
            tmodel.cancelAnimation({ mode: "hold", commitStyle: false });
        }
        // A detached subtree won't get a layout pass to release its entries
        // from the ancestor and bracket maps.
        if (tmodel.dirtyLayout) {
            tmodel.removeLayoutDirty(tmodel, Object.keys(tmodel.dirtyLayout.oids));
        }
        tmodel.updatingTargetList.length = 0;
        tmodel.activeTargetList.length = 0;
        tmodel.animatingMap?.clear();
        tmodel.clearUpdatingChildren();
        tmodel.clearActiveChildren();
        tmodel.clearAnimatingChildren();

        getLocationManager().domIslandSet.delete(tmodel);

        if (App.tmodelIdMap[tmodel.oid] === tmodel) {
            delete App.tmodelIdMap[tmodel.oid];
        }
    }

    static getOriginalNames(tmodel, key) {
        let originalTModel, originalTargetName;

        if (tmodel.isTargetImperative(key)) {
            originalTModel = tmodel.targetValues[key]?.originalTModel;
            originalTargetName = tmodel.targetValues[key]?.originalTargetName;
        } else {
            originalTModel = tmodel.targets[key]?.originalTModel;
            originalTargetName = tmodel.targets[key]?.originalTargetName;
        }

        return { originalTModel, originalTargetName };
    }

    static resetTargetState(tmodel, targetName, options = {}, visited = new Set()) {
        if (!tmodel || !targetName) {
            return;
        }

        TargetUtil.resetSingleTargetState(tmodel, targetName);
        TargetUtil.resetTargetChildActions(tmodel, targetName, options, visited);

        const target = tmodel.targets[targetName];
        const nextTarget = target?.activateNextTarget;
        const nextTargetDef = tmodel.targets[nextTarget];

        if (!nextTargetDef || (!nextTarget.endsWith('$') && nextTargetDef.active === false)) {
            return;
        }

        TargetUtil.resetTargetsBetween(tmodel, targetName, nextTarget, options, visited);
        TargetUtil.resetTargetPipelineState(tmodel, nextTarget, options, visited);
    }

    static resetTargetPipelineState(tmodel, targetName, options = {}, visited = new Set()) {
        if (!tmodel || !targetName) {
            return;
        }

        TargetUtil.resetSingleTargetState(tmodel, targetName);
        TargetUtil.resetTargetChildActions(tmodel, targetName, options, visited);

        const target = tmodel.targets[targetName];
        const nextTarget = target?.activateNextTarget;

        if (!nextTarget) {
            return;
        }

        const nextTargetDef = tmodel.targets[nextTarget];

        if (!nextTargetDef || (!nextTarget.endsWith('$') && nextTargetDef.active === false)) {
            return;
        }

        TargetUtil.resetTargetsBetween(tmodel, targetName, nextTarget, options, visited);
        TargetUtil.resetTargetPipelineState(tmodel, nextTarget, options, visited);
    }

    static resetTargetsBetween(tmodel, fromTarget, toTarget, options = {}, visited = new Set()) {
        const names = tmodel.functionTargetNames;
        const fromIndex = names.indexOf(fromTarget);
        const toIndex = names.indexOf(toTarget);

        if (fromIndex < 0 || toIndex < 0 || toIndex <= fromIndex) {
            return;
        }

        for (let i = fromIndex + 1; i < toIndex; i++) {
            const key = names[i];

            TargetUtil.resetSingleTargetState(tmodel, key);
            TargetUtil.resetTargetChildActions(tmodel, key, options, visited);
        }
    }

    static resetTargetChildState(tmodel, options = {}, visited = new Set()) {
        if (tmodel.isLightweightChild) {
            return;
        }

        const sig = `${tmodel.oid}`;

        if (visited.has(sig)) {
            return;
        }

        visited.add(sig);

        const names = Object.keys(tmodel.targetValues);

        for (let i = 0; i < names.length; i++) {
            const key = names[i];

            TargetUtil.resetSingleTargetState(tmodel, key);
            TargetUtil.resetTargetChildActions(tmodel, key, options, visited);
        }
    }

    static resetTargetChildActions(tmodel, key, options = {}, visited = new Set()) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);

        if (!targetValue) {
            return;
        }

        for (const child of [...(targetValue.childAction ?? [])]) {
            if (child) {
                TargetUtil.resetTargetChildState(child, options, visited);
            }
        }

        if (options.clearChildActions && Array.isArray(targetValue.childAction)) {
            targetValue.childAction = [];
        }
    }
    
    static clearTriggeredByCompleteCount(tmodel, nextTarget, key) {
        const nextTargetValue = TargetUtil.getOwnTarget(tmodel.targetValues, nextTarget);
        const map = nextTargetValue?.triggeredByCompleteCountMap;

        if (!map) {
            return;
        }

        map.delete(key);

        if (map.size === 0) {
            nextTargetValue.triggeredByCompleteCountMap = undefined;
        }
    }

    static resetTargetStateOnly(tmodel, key) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        const nextTarget = tmodel.targets[key]?.activateNextTarget;

        if (nextTarget?.endsWith("$$")) {
            TargetUtil.clearTriggeredByCompleteCount(tmodel, nextTarget, key);
        }

        if (targetValue) {
            delete targetValue.loadingSourceKey;
            delete targetValue.loadingResult;
            targetValue.completeCount = 0;
            targetValue.triggeredByCompleteCountMap = undefined;
            targetValue.resetFlag = true;
            targetValue.onCompleteFired = false;
            targetValue.lastHandledUpdateCount = targetValue.updateCount;
            targetValue.visibleCompleteSignature = undefined;
            targetValue.status = "";
        }

        tmodel.removeFromActiveTargets(key);
        tmodel.removeFromAnimatingMap(key);
        tmodel.removeFromUpdatingTargets(key);

        TargetUtil.clearPendingTarget(tmodel, key);
    }

    static resetSingleTargetState(tmodel, key) {
        const wasAnimating = tmodel.animatingMap?.has(key) === true;

        TargetUtil.resetTargetStateOnly(tmodel, key);

        if (wasAnimating) {
            // A Web Animation can contain multiple targets; cancelling it may still affect other targets.
            tmodel.cancelAnimation();
        }
    }

    static resetRemovedChildTarget(tmodel, key, child) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);

        if (!targetValue) {
            return;
        }

        TargetUtil.resetTargetStateOnly(tmodel, key);

        const children = targetValue.childAction;
        const index = children?.indexOf(child) ?? -1;

        if (index >= 0) {
            children.splice(index, 1);
        }
    }

    static convertAnimatingTargetsToUpdating(tmodels) {
        for (const tmodel of tmodels) {
            if (!tmodel?.hasAnimatingTargets()) {
                continue;
            }

            const animatingTargets = [ ...tmodel.getAnimatingTargets() ];

            for (const targetName of animatingTargets) {
                tmodel.setTargetStatus(targetName, "updating");

                tmodel.removeFromAnimatingMap(targetName);
            }
        }
    }

    static getResetOptions(options) {
        const reset = options?.reset;

        return {
            shouldReset: reset === true || reset === 'pipeline' || reset === 'tree' || reset === 'all',
            clearChildActions: reset === 'tree' || reset === 'all'
        };
    }

    static isTargetUpdating(tmodel, key) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);

        if (!targetValue) {
            return false;
        }

        const valuePointer = tmodel.getValueListPointer(key);
        const cycle = tmodel.getTargetCycle(key);
        const cycles = tmodel.getTargetCycles(key);
        const step = tmodel.getTargetStep(key);
        const steps = tmodel.getTargetSteps(key);

        if (Array.isArray(targetValue.valueList) && valuePointer < targetValue.valueList.length) {
            return true;
        } else if (tmodel.isTargetImperative(key) && cycle < cycles - 1) {
            return true;
        } else if (step < steps) {
            return true;
        }

        return false;
    }

    static disableEventBatching(tmodel, key) {
        if (!tmodel || !key || !TargetData.allEventMap[TargetUtil.getTargetName(key)]) {
            return;
        }

        const target = TargetUtil.getOwnTarget(tmodel.targets, key);
        if (target) {
            target.eventBatchable = false;
        }
    }
    
    static hasPendingCompletionCallbacks(tmodel) {
        return Object.entries(tmodel.targetValues).some(([key, value]) =>
            value.status === 'done' &&
            !value.onCompleteFired &&
            typeof tmodel.targets[key]?.onComplete === 'function'
        );
    }
}

export { TargetUtil };