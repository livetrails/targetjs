// TargetManager.js
import { TargetExecutor } from "./TargetExecutor.js";
import { getRunScheduler, getAnimationManager, getVisibles } from "./App.js";
import { TUtil } from "./TUtil.js";
import { TargetUtil } from "./TargetUtil.js";
import { TModelUtil } from "./TModelUtil.js";
import { Easing } from "./Easing.js";
import { ParticleUtil } from "./ParticleUtil.js";
import { SearchUtil } from "./SearchUtil.js";
import { ScheduleUtil } from "./ScheduleUtil.js";
import { AnimationUtil } from "./AnimationUtil.js";

/**
 * Manages target execution/cycles and updates actual values toward target values.
 * It also delegates animatable style targets to AnimationManager
 */
class TargetManager {
    applyTargetValues(tmodel, activeList = tmodel.activeTargetList.slice(0)) {
        for (const key of activeList) {
            if (!tmodel.isTargetImperative(key)) {
                this.applyTargetValue(tmodel, key);
            }
        }
    }

    applyTargetValue(tmodel, key) {
        const target = TargetUtil.getOwnTarget(tmodel.targets, key);

        if (!TUtil.isDefined(target)) {
            tmodel.removeFromActiveTargets(key);
            return;
        }
       
        if (ScheduleUtil.shouldPauseTarget(tmodel, key)) {
            return;
        }

        if (tmodel.isExecuted(key)) {
            if (TargetUtil.hasBlockingImperativeTargets(tmodel, key)) {
                return;
            }

            if (tmodel.isTargetInLoop(key)) {
                const childAction = tmodel.targetValues[key]?.childAction;
                const completionScope = target.completionScope;

                if (completionScope !== 'none' && childAction?.length &&
                        TargetUtil.areTargetChildrenComplete(childAction, completionScope) !== true) {
                    return;
                }
            }
        }
        
        if (tmodel.isExecuted(key) && tmodel.getTargetStep(key) === tmodel.getTargetSteps(key)) { 
            if (tmodel.isScheduledPending(key)) {
                return;
            }
            const schedulePeriod = ScheduleUtil.scheduleExecution(tmodel, key);         
            if (schedulePeriod > 0) {
                getRunScheduler().schedule(schedulePeriod, `targetSchedule__${tmodel.oid}`);
                return;
            }
        }
        
        if (!tmodel.isTargetEnabled(key)) {
            if (target.needsReactivation) {
                tmodel.removeFromActiveTargets(key);
            }
            return;
        }

        tmodel.resetScheduleTimeStamp(key);

        TargetExecutor.executeDeclarativeTarget(tmodel, key, { prepare: true });

        TargetUtil.shouldActivateNextTarget(tmodel, key);
    }

    setActualValues(tmodel, updatingList) {
        if (!updatingList.length) { 
            return;
        }
        
        updatingList = updatingList.slice(0);

        let schedulePeriod = 0;

        for (const key of updatingList) {
            if (!TargetUtil.getOwnTarget(tmodel.targetValues, key) || ScheduleUtil.shouldPauseTarget(tmodel, key)) {
                continue;
            }

            schedulePeriod = ScheduleUtil.scheduleExecution(tmodel, key);
            
            if (schedulePeriod > 0) {  
                getRunScheduler().scheduleOnlyIfEarlier(schedulePeriod, `setActualValues-${tmodel.oid}-${key}`);
            } else {
                tmodel.resetScheduleTimeStamp(key);
                this.setActualValue(tmodel, key);
            }
        }
                            
        const batch = tmodel.waapiBatch;
        
        if (!batch || !tmodel.hasDom()) {
            tmodel.waapiBatch = undefined;
            return;
        }
                
        getAnimationManager().animate(tmodel, batch, AnimationUtil.getAnimationHooks());
        
        tmodel.waapiBatch = undefined;
    }

    /**
     * Stage 4: configure a lightweight GPU child's animation segment.
     * TargetExecutor/TargetManager continue to own ordinary TModel targets;
     * ParticleRuntime remains only the lightweight child program scheduler.
     *
     * Keep the segment descriptor on the existing execution object so runtime
     * snapshot/restore and imperative overrides remain compatible.
     */
    prepareParticleSegment(runtime, execution, runtimeTarget, child) {
        const target = runtimeTarget.target;
        const segmentIndex = execution.segmentIndex;

        execution.from = execution.values[segmentIndex];
        execution.to = execution.values[segmentIndex + 1];
        execution.steps = Math.max(0, Number(runtime.resolveOption(target.steps, child, segmentIndex)) || 0);
        execution.interval = Math.max(0, Number(runtime.resolveOption(target.interval, child, segmentIndex)) || 0);

        if (execution.steps > 0 && !execution.interval) {
            execution.interval = 8;
        }

        execution.easingName = runtime.resolveOption(target.easing, child, segmentIndex);
        // Each group segment gets a fresh execution, including loop restarts.
        // Waiting until the next frame to start its clock adds a frame per
        // segment. Keep deferred starts for hidden or pause-controlled groups.
        if (execution.kind === 'group' && execution.steps > 0 && !execution.pauseOn &&
                !runtime.visibilityPaused && child.isVisible()) {
            execution.segmentStartTime = TUtil.now();
        }
        execution.segmentReady = true;
    }

    /** Apply an immediate GPU-child segment through the same manager as timed updates. */
    snapParticleSegment(runtime, index, execution) {
        const changed = runtime.setExecutionValue(index, execution, execution.to);
        if (changed && execution.kind === "render") {
            runtime.tmodel.requestParticleRender();
        }
    }

    /**
     * Advance active lightweight GPU child animations using one common
     * TargetManager-owned clock, interpolation and completion path.
     *
     * The runtime provides stable child indices and sequencing promises, not
     * another animation implementation. Operates in O(active animations) and
     * does not allocate a full TModel for each GPU particle.
     */
    advanceParticleAnimations(runtime, now = TUtil.now()) {
        const tmodel = runtime.tmodel;
        let renderChanged = false;
        let layoutChanged = false;

        for (const execution of runtime.activeRenderExecutions) {
            // A logical group has no draw slot (index -1). Its descendants
            // inherit the transform written to the group by the runtime.
            const isGroup = execution.kind === 'group';
            const child = isGroup ? execution.group : tmodel.childHandles[execution.index];
            // Removal/disposal may have invalidated a pending lightweight
            // execution before the next animation frame arrives.
            if (!child || execution.cancelled || (isGroup && !child.exists())) {
                runtime.activeRenderExecutions.delete(execution);
                const resolve = execution.resolve;
                execution.resolve = undefined;
                resolve?.();
                continue;
            }

            const paused = child.val("isVisible") === false ||
                (typeof execution.pauseOn === "function"
                    ? execution.pauseOn.call(child)
                    : execution.pauseOn === true);
            // Reuse this decision so observing an animation never re-runs pauseOn.
            const observer = execution.resolve;
            if (observer?.particleSource && observer.particlePaused !== !!paused) {
                runtime.setChildAnimationPaused(execution, !!paused);
            }
            if (paused) {
                if (execution.segmentStartTime) {
                    execution.pausedAt ??= now;
                }
                continue;
            }

            if (!execution.segmentStartTime) {
                execution.segmentStartTime = now - execution.step * execution.interval;
                execution.pausedAt = undefined;
            } else if (execution.pausedAt !== undefined) {
                execution.segmentStartTime += now - execution.pausedAt;
                execution.pausedAt = undefined;
            }

            const elapsed = now - execution.segmentStartTime;
            const step = execution.interval > 0
                ? Math.min(Math.floor(elapsed / execution.interval), execution.steps)
                : execution.steps;

            if (step <= execution.step) {
                continue;
            }

            const easing = execution.easingName
                ? Easing.easingFunction(execution.easingName)
                : undefined;
            const progress = step / execution.steps;
            const easedProgress = easing ? easing(progress) : progress;
            const value = TModelUtil.morph(execution.targetName, execution.from, execution.to, easedProgress);
            const valueChanged = runtime.setExecutionValue(execution.index, execution, value);

            if (execution.kind === "render" && valueChanged &&
                    ParticleUtil.affectsChildFlowLayout(execution.targetName)) {
                layoutChanged = true;
            }

            if (execution.kind === "render") {
                renderChanged ||= valueChanged;
            }

            execution.step = step;

            if (step >= execution.steps) {
                runtime.activeRenderExecutions.delete(execution);
                const resolve = execution.resolve;
                execution.resolve = undefined;
                resolve?.();
            }
        }

        if (layoutChanged) {
            tmodel.invalidateLayout();
        }
        if (renderChanged) {
            tmodel.requestParticleRender();
        }
    }

    findOriginalTModel(tmodel, originalTargetName) {
        return SearchUtil.findParentByTarget(tmodel, originalTargetName)
                || getVisibles().find(tmodel => tmodel.targets[originalTargetName]);
    }
    
    fireOnStep(tmodel, key, step) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        if (!targetValue) {
            return;
        }
        const theValue = tmodel.getTargetValue(key);
        const steps = tmodel.getTargetSteps(key);
        const target = TargetUtil.getOwnTarget(tmodel.targets, key);

        tmodel.setLastUpdate(key);
        tmodel.setTargetMethodName(key, "value");
        
        const originalTargetName = targetValue.originalTargetName;
        let originalTarget = TargetUtil.getOwnTarget(tmodel.targets, originalTargetName);
        let originalTModel = tmodel;

        tmodel.setTargetMethodName(key, 'value');

        if (!originalTarget && originalTargetName) {
            originalTModel = this.findOriginalTModel(tmodel, originalTargetName);
            originalTarget = TargetUtil.getOwnTarget(originalTModel?.targets, originalTargetName);
        }
        
        let needsRefire = false;

        if (tmodel.isTargetImperative(key)) {
            if (originalTarget) {
                const capKey = TargetUtil.getTargetName(TUtil.capitalizeFirstLetter(key));
                
                if (typeof originalTarget[`on${capKey}Step`] === 'function') {            
                    originalTarget[`on${capKey}Step`].call(originalTModel, originalTModel.val(key), theValue, step, steps);
                    originalTModel.setTargetMethodName(originalTargetName, [`on${capKey}Step`]);
                    needsRefire = true;
                } else if (typeof originalTarget.onImperativeStep === "function") {
                    originalTarget.onImperativeStep.call(originalTModel, key, originalTModel.val(key), theValue, step, steps);
                    originalTModel.setTargetMethodName(originalTargetName, "onImperativeStep");
                    needsRefire = true;
                }
            
                if (typeof originalTarget.onUpdate === 'function' ||
                    (originalTarget.activateNextTarget?.endsWith('$') && !originalTarget.activateNextTarget.endsWith('$$'))) {
                    needsRefire = true;
                    TargetUtil.shouldActivateNextTarget(tmodel, key);
                }
            }
            
        } else {
            needsRefire = tmodel.handleSpecialTargetStep(key, step, steps) || needsRefire;
            needsRefire = TUtil.handleValueChange(tmodel, key) || needsRefire;

            if (typeof target?.onUpdate === 'function' ||
                (target?.activateNextTarget?.endsWith('$') && !target.activateNextTarget.endsWith('$$'))) {
                needsRefire = true;
                TargetUtil.shouldActivateNextTarget(tmodel, key);
            }
        }
        
        return needsRefire;
    }

    fireOnEnd(tmodel, key) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        
        if (!targetValue) {
            return;
        }
        const theValue = tmodel.getTargetValue(key);
        const steps = tmodel.getTargetSteps(key);
        tmodel.setLastUpdate(key);  
        
        const originalTargetName = targetValue.originalTargetName;
        let originalTarget = TargetUtil.getOwnTarget(tmodel.targets, originalTargetName);
        let originalTModel = tmodel;
        
        if (!originalTarget && originalTargetName) {
            originalTModel = this.findOriginalTModel(tmodel, originalTargetName);
            originalTarget = TargetUtil.getOwnTarget(originalTModel?.targets, originalTargetName);
        }

        const newStatus = this.calculateTargetStatus(tmodel, key);
        tmodel.setTargetStatus(key, newStatus); 
        tmodel.handleSpecialTargetEnd(key);
        
        if (tmodel.isTargetImperative(key)) { 
            const capKey = TargetUtil.getTargetName(TUtil.capitalizeFirstLetter(key));
            
            if (originalTarget && typeof originalTarget[`on${capKey}End`] === "function") {
                originalTarget[`on${capKey}End`].call(originalTModel, originalTModel.val(key), theValue, steps, steps);
                originalTModel.setTargetMethodName(originalTargetName, [`on${capKey}End`]);
            } else if (originalTarget && typeof originalTarget.onImperativeEnd === "function") {
                originalTarget.onImperativeEnd.call(originalTModel, key, originalTModel.val(key));
                originalTModel.setTargetMethodName(originalTargetName, "onImperativeEnd");
            }
            if (tmodel.getTargetCycle(key) < tmodel.getTargetCycles(key) - 1) {
                tmodel.incrementTargetCycle(key);
                tmodel.resetTargetStep(key);
                tmodel.resetTargetInitialValue(key);
                delete targetValue.valuePointer;
            }
        } else {
            if (tmodel.getTargetCycle(key) < tmodel.getTargetCycles(key) - 1) {
                tmodel.incrementTargetCycle(key);
                tmodel.resetTargetStep(key);
                tmodel.resetTargetInitialValue(key);
                tmodel.resetTargetExecutionFlag(key);
                delete targetValue.valuePointer;
                TargetExecutor.executeDeclarativeTarget(tmodel, key);
            }
            
            TUtil.handleValueChange(tmodel, key);

            const target = TargetUtil.getOwnTarget(tmodel.targets, key);
            if (typeof target?.onStepsEnd === "function") {
                target.onStepsEnd.call(tmodel, tmodel.getTargetCycle(key));
                tmodel.setTargetMethodName(key, "onStepsEnd");
            }
            
            
        }

        TargetUtil.shouldActivateNextTarget(tmodel, key);
    }
    
        
    calculateTargetStatus(tmodel, key) {
        if (TargetUtil.isTargetUpdating(tmodel, key)) {
            return 'updating';
        }

        const cycle = tmodel.getTargetCycle(key);
        const cycles = tmodel.getTargetCycles(key);

        if (tmodel.isTargetInLoop(key) || cycle < cycles - 1) {
            return 'active';
        }

        return 'done';
    }

    catchupTargetByElapsed(tmodel, key, { fireEnd = false } = {}) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);

        if (!targetValue) {
            return { done: false };
        }

        const progress = ScheduleUtil.advanceTargetByElapsed(tmodel, key);
        const step = progress.step;
        const valuePointer = progress.valuePointer;
        const cycle = progress.cycle;
        const cycles = tmodel.getTargetCycles(key);

        if (progress.done) {
            const finalValue = targetValue.valueList?.length ? targetValue.valueList[targetValue.valueList.length - 1] : tmodel.getTargetValue(key);

            tmodel.val(key, finalValue);
            tmodel.setActual(key, finalValue);
            tmodel.addToStyleTargetList(key);

            targetValue.step = progress.steps ?? tmodel.getTargetSteps(key);
            targetValue.valuePointer = targetValue.valueList?.length ?? valuePointer;
            targetValue.value = finalValue;
            targetValue.cycle = cycles;

            delete targetValue.catchupAt;

            if (fireEnd) {
                this.fireOnEnd(tmodel, key);
            }

            return {
                done: true,
                step: targetValue.step,
                cycle: cycles,
                valuePointer: targetValue.valuePointer
            };
        }

        if (targetValue.valueList?.length) {
            targetValue.valuePointer = valuePointer;
            targetValue.initialValue = targetValue.valueList[valuePointer - 1];
            targetValue.value = targetValue.valueList[valuePointer];

            targetValue.steps = targetValue.stepList[(valuePointer - 1) % targetValue.stepList.length];

            targetValue.interval = Array.isArray(targetValue.intervalList)
                ? targetValue.intervalList[(valuePointer - 1) % targetValue.intervalList.length]
                : targetValue.interval;

            targetValue.easing = targetValue.easingList[(valuePointer - 1) % targetValue.easingList.length];
        }



        targetValue.step = step;
        targetValue.cycle = cycle;

        const theValue = tmodel.getTargetValue(key);
        const steps = tmodel.getTargetSteps(key);
        
        let initialValue = tmodel.getTargetInitialValue(key);

        if (!TUtil.isDefined(initialValue)) {
            initialValue = this.resolveInitialValue(tmodel, key, theValue);
            tmodel.setTargetInitialValue(key, initialValue);
        }

        const value = step > 0
            ? TModelUtil.easingMorph(tmodel, key, initialValue, theValue, step, steps)
            : initialValue;

        tmodel.val(key, value);
        tmodel.setActual(key, value);
        tmodel.addToStyleTargetList(key);

        return {
            done: false,
            step,
            cycle,
            valuePointer
        };
    }

    setActualValue(tmodel, key) {
        const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);
        if (!targetValue) {
            return;
        }

        if (!this.canUpdateTarget(tmodel, key)) {
            return;
        }
       
        const state = this.getTargetUpdateState(tmodel, key);

        if (!TUtil.isDefined(state.initialValue)) {
            state.initialValue = this.resolveInitialValue(tmodel, key, state.theValue);
            tmodel.setTargetInitialValue(key, state.initialValue);
        }

        const catchup = this.catchupTargetByElapsed(tmodel, key, { fireEnd: true });

        if (catchup.done) {
            getRunScheduler().scheduleOnlyIfEarlier(1, `${tmodel.oid}---${key}-catchup-finished`);
            return;
        }

        const step = catchup.step ?? 0;
        const valuePointer = catchup.valuePointer ?? tmodel.getValueListPointer(key);

        if (tmodel.canBeAnimated(key)) {
            this.animateActualValue(tmodel, key, targetValue, state, step, valuePointer);
        } else {
            this.updateActualValue(tmodel, key, targetValue, state, step);
        }
    }

    canUpdateTarget(tmodel, key) {
        if (!tmodel.isTargetImperative(key) && !tmodel.isTargetEnabled(key)) {
            getRunScheduler().schedule(15, `setActualValue-postpone-${tmodel.oid}`);
            return false;
        }

        return true;
    }

    getTargetUpdateState(tmodel, key) {
        return {
            theValue: tmodel.getTargetValue(key),
            cleanKey: TargetUtil.getTargetName(key),
            steps: tmodel.getTargetSteps(key),
            cycle: tmodel.getTargetCycle(key),
            interval: tmodel.getTargetInterval(key),
            initialValue: tmodel.getTargetInitialValue(key),
            lastUpdateTime: tmodel.getLastUpdate(key),
            now: TUtil.now()
        };
    }

    resolveInitialValue(tmodel, key, theValue) {
        if (TUtil.isDefined(tmodel.val(key))) {
            return tmodel.val(key);
        }

        if (typeof theValue === 'number') {
            return 0;
        }

        return undefined;
    }


    animateActualValue(tmodel, key, targetValue, state, step, valuePointer) {
        if (!tmodel.hasDom()) {
            tmodel.addToNoDomUpdatingTargets(key);
            return;
        }

        const newValue = step > 0 ? TModelUtil.easingMorph(tmodel, key, state.initialValue, state.theValue, step, state.steps) : state.initialValue;

        const cycleDuration = AnimationUtil.handleWebAnimationAPI(tmodel,state.cleanKey, key, targetValue, newValue, state.theValue, valuePointer,
                    step, state.steps, state.interval, 0, false, true);

        // AnimationUtil already expands all cycles for value lists.
        if (targetValue.valueList?.length) {
            return;
        }

        const cycles = tmodel.isTargetImperative(key) ? tmodel.getTargetCycles(key) : 1;

        for (let c = 1; c < cycles; c++) {
            AnimationUtil.handleWebAnimationAPI(tmodel, state.cleanKey, key, targetValue, newValue, state.theValue, valuePointer, 
                step, state.steps, state.interval, c * cycleDuration, true, false);
        }
    }     

    updateActualValue(tmodel, key, targetValue, state, step) {
        if (step <= state.steps) {
            tmodel.incrementTargetStep(key, state.now, state.lastUpdateTime, state.interval, state.steps);
            const newValue = TModelUtil.easingMorph(tmodel, key, state.initialValue, state.theValue, step, state.steps );
            tmodel.val(key, newValue);
            tmodel.setActual(key, newValue);
            tmodel.addToStyleTargetList(key);

            this.fireOnStep(tmodel, key, step);

            if (tmodel.getTargetStep(key) < state.steps) {
                getRunScheduler().scheduleOnlyIfEarlier(state.interval, `${tmodel.oid}---${key}-${step}/${state.steps}-${state.cycle}-${state.interval}` );
                return;
            }
        }

        this.finishCurrentSegment(tmodel, key, targetValue, state);
    }
    
    finishCurrentSegment(tmodel, key, targetValue, state) {
        tmodel.val(key, state.theValue);
        tmodel.setActual(key, state.theValue);
        tmodel.addToStyleTargetList(key);

        targetValue.step = state.steps;
        tmodel.setLastUpdate(key);

        let scheduleTime = 1;

        if (targetValue.valueList) {
            tmodel.incrementValueListPointer(key);
            const nextPointer = tmodel.getValueListPointer(key);
            
            if (nextPointer < targetValue.valueList.length) {
                tmodel.resetTargetStep(key);
                targetValue.initialValue = targetValue.value;
                targetValue.value = targetValue.valueList[nextPointer];
                targetValue.steps = targetValue.stepList[(nextPointer - 1) % targetValue.stepList.length];
                targetValue.interval = Array.isArray(targetValue.intervalList) ? targetValue.intervalList[(nextPointer - 1) % targetValue.intervalList.length] : 0;
                targetValue.easing = targetValue.easingList[(nextPointer - 1) % targetValue.easingList.length];
                scheduleTime = state.interval;
            } else {
                this.fireOnEnd(tmodel, key);
            }
        } else {
            this.fireOnEnd(tmodel, key);
        }

        getRunScheduler().scheduleOnlyIfEarlier(scheduleTime, `${tmodel.oid}---${key}-${state.steps}/${state.steps}-${state.cycle}-${scheduleTime}`);
    }    
}

export { TargetManager };