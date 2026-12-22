// AnimationUtil.js
import { TargetUtil } from "./TargetUtil.js";
import { TargetData } from "./TargetData.js";
import { TModelUtil } from "./TModelUtil.js";
import { getAnimationManager, getTargetManager } from "./App.js";
import { ScheduleUtil } from "./ScheduleUtil.js"
import { TUtil } from "./TUtil.js";
/**
 * It provides helper functions for Animation.
 */
class AnimationUtil {
    
    static emptyBatch() {
        return {
            frames: [],
            keyMap: {},
            targetValueEpochs: {},
            totalDuration: 0
        };
    }

    static isCurrentRecord(record) {
        const targetValue = record.tmodel.targetValues[record.originalKey];
        return record.status !== 'detached' && !!targetValue &&
                targetValue.epoch === record.targetValueEpoch;
    }
    
    static retireInterruptedTarget(tmodel, key) {
        // A replacement releases the old dependency without reporting that
        // the superseded animation reached its destination.
        tmodel.targetValues[key].onCompleteFired = true;
        tmodel.setTargetStatus(key, 'done');
        TargetUtil.shouldActivateNextTarget(tmodel, key);
    }

    static overrideAnimatedKeyWithSnap(tmodel, keys, values) {
        const keyList = Array.isArray(keys) ? keys : [keys];
        const valueList = Array.isArray(values) ? values : [values];
        
        const tfMap0 = {};
        const styleMap0 = {};
        const keyMeta0 = new Map();

        const tfMap1 = {};
        const styleMap1 = {};
        const keyMeta1 = new Map();

        const keyMap = {};
        const targetValueEpochs = {};
        
        let needsAnimation = false;

        for (let i = 0; i < keyList.length; i++) {
            const key = keyList[i];

            needsAnimation = true;
            
            const value = valueList[i];
            const targetValue = tmodel.targetValues[key] || TargetUtil.emptyValue();
         
            const cleanKey = TargetUtil.getTargetName(key);

            if (TargetData.isTransformKey(cleanKey)) {
                tfMap0[cleanKey] = value;
                tfMap1[cleanKey] = value;
            } else {
                styleMap0[cleanKey] = value;
                styleMap1[cleanKey] = value;
            }

            keyMeta0.set(cleanKey, { steps: 1, interval: 1 });
            keyMeta1.set(cleanKey, { steps: 1, interval: 1 });

           (keyMap[cleanKey] = new Set()).add(key);
            targetValueEpochs[key] = targetValue.epoch;

            targetValue.value = value;
            targetValue.steps = 1;
            targetValue.interval = 0;
            targetValue.snapAnimation = true;
        }
        
        if (!needsAnimation) {
            return;
        }

        const frames = [];
        
        frames.push({
            keyTime: 0,
            tfMap: tfMap0,
            styleMap: styleMap0,
            keyMeta: keyMeta0
        });

        frames.push({
            keyTime: 1,
            tfMap: tfMap1,
            styleMap: styleMap1,
            keyMeta: keyMeta1
        });

        const batch = {
            frames,
            keyMap,
            targetValueEpochs,
            snap: true,
            totalDuration: 1
        };
                
        getAnimationManager().animate(tmodel, batch, AnimationUtil.getAnimationHooks());
    }
    
    static addUnitsToFrame(out) {
        for (const k of Object.keys(out)) {
            if (k === 'offset' || k === 'transform') {
                continue;
            }

            let v = out[k];

            if (v === undefined || v === null || Number.isNaN(v)) {
                delete out[k];
                continue;
            }

            if (typeof v === 'number' && TargetData.styleWithUnitMap[k]) {
                if ((k === 'width' || k === 'height') && v < 0) {
                    v = 0;
                }
                
                out[k] = `${v}px`;
            }
        }
    }
    
    static getAnimationHooks() {
        return {
            morph: (tm, key, from, to, step, steps) =>
                TModelUtil.easingMorph(tm, key, from, to, step, steps),

            fireOnStep: (tm, key, step) =>
                getTargetManager().fireOnStep(tm, key, step),

            fireOnEnd: (tm, key) =>
                getTargetManager().fireOnEnd(tm, key)
        };
    }

    static addToUpdatingTargets(tmodel, originalKeys) {
        const recordMap = getAnimationManager().recordMap;
        const records = [];

        for (const [, record] of recordMap) {
            if (record.tmodel !== tmodel) {
                continue;
            }

            if (originalKeys && !originalKeys.has(record.originalKey)) {
                continue;
            }

            records.push(record);
        }

        for (const record of records) {
            const { originalKey } = record;

            if (!AnimationUtil.isCurrentRecord(record)) {
                continue;
            }
            
            tmodel.noDomUpdatingTargets?.delete(originalKey);

            if (tmodel.noDomUpdatingTargets?.size === 0) {
                tmodel.noDomUpdatingTargets = undefined;
            }

            tmodel.setTargetStatus(originalKey, 'updating');
            tmodel.removeFromAnimatingMap(originalKey);
        }
    }
    
    static addToNODomUpdatingTargets(tmodel, originalKeys) {     
        const recordMap = getAnimationManager().recordMap;
        const records = [];

        for (const [, record] of recordMap) {
            if (record.tmodel !== tmodel) {
                continue;
            }

            if (originalKeys && !originalKeys.has(record.originalKey)) {
                continue;
            }

            records.push(record);
        }

        for (const record of records) {
            if (!AnimationUtil.isCurrentRecord(record)) {
                continue;
            }

            const { originalKey } = record;
            tmodel.addToNoDomUpdatingTargets(originalKey);
        }
    }
    
    static removeKeysFromBatch(batch, originalKeys) {
        if (!batch || !originalKeys?.size) {
            return;
        }

        for (const frame of batch.frames) {
            for (const originalKey of originalKeys) {
                const cleanKey = TargetUtil.getTargetName(originalKey);
                delete frame.styleMap[cleanKey];
                delete frame.tfMap[cleanKey];

                if (frame.keyMeta) {
                    frame.keyMeta.delete(cleanKey);
                }
            }
        }

        for (const originalKey of originalKeys) {
            const cleanKey = TargetUtil.getTargetName(originalKey);
            for (const key of batch.keyMap[cleanKey] ?? []) {
                delete batch.targetValueEpochs?.[key];
            }
            delete batch.keyMap[cleanKey];
        }

        batch.frames = batch.frames.filter(frame => {
            return Object.keys(frame.styleMap).length ||
                   Object.keys(frame.tfMap).length;
        });

        batch.totalDuration = batch.frames.length ? batch.frames[batch.frames.length - 1].keyTime : 0;
    }
        
    static updateTModelFromRecord(record) {
        const { tmodel, originalKey, cleanKey } = record;

        if (!tmodel.hasDom() || !AnimationUtil.isCurrentRecord(record)) {
            return;
        }

        const targetValue = tmodel.targetValues[originalKey];
        const result = AnimationUtil.getValueFromAnim(record);

        if (!result) {
            return;
        }

        const {
            value,
            step,
            steps,
            cycle,
            valuePointer,
            from,
            to,
            interval,
            easing
        } = result;

        getAnimationManager().setAt(tmodel, cleanKey, value);

        tmodel.val(originalKey, value);

        if (targetValue) {
            if (targetValue.valueList?.length) {
                AnimationUtil.syncListTargetSegment(targetValue, result);
            } else {
                if (TUtil.isDefined(from)) {
                    targetValue.initialValue = from;
                }

                if (TUtil.isDefined(to)) {
                    targetValue.value = to;
                }

                if (TUtil.isDefined(steps)) {
                    targetValue.steps = steps;
                }

                if (TUtil.isDefined(interval)) {
                    targetValue.interval = interval;
                }

                if (TUtil.isDefined(easing)) {
                    targetValue.easing = easing;
                }
            }

            if (TUtil.isDefined(step)) {
                targetValue.step = step;
            }

            if (TUtil.isDefined(valuePointer)) {
                targetValue.valuePointer = valuePointer;
            }

            if (TUtil.isDefined(cycle)) {
                targetValue.cycle = cycle;
            }

            targetValue.lastUpdate = TUtil.now();

            tmodel.setActual(originalKey, value);

            const fireKey = `${cycle}:${valuePointer}:${step}`;

            if (record.needsFireOnStep && step > 0 && steps > 0 && record.lastFireOnStepKey !== fireKey) {
                record.lastFireOnStepKey = fireKey;
                const needsRefire = record.hooks.fireOnStep(tmodel, originalKey, step);

                if (!needsRefire) {
                    record.needsFireOnStep = false;
                }
            } else if (record.needsFireOnStep && steps > 0 && !targetValue.isImperative) {
                // Native frames can change the value before step 1 or within
                // one rounded step. Keep step hooks and $ followers deduplicated.
                TUtil.handleValueChange(tmodel, originalKey);
            }
        }

        return result;
    }

    static getValueFromAnim(record) {
        const ct = record.anim.effect?.getComputedTiming?.();

        if (!ct) {
            return;
        }

        const progress = TUtil.isDefined(ct.progress) ? TUtil.limit(ct.progress, 0, 1) : 1;

        return AnimationUtil.getValueFromFrames(record, progress);
    }

    static getValueFromFrames(record, progress) {
        const { originalKey, frames } = record;

        if (!frames || frames.length < 2) {
            return;
        }

        const p = TUtil.limit(progress, 0, 1);

        const last = frames.length - 1;
        let framePointer = 0;

        if (p <= frames[0].offset) {
            framePointer = 0;
        } else if (p >= frames[last].offset) {
            framePointer = last - 1;
        } else {
            for (let i = 0; i < last; i++) {
                if (p >= frames[i].offset && p < frames[i + 1].offset) {
                    framePointer = i;
                    break;
                }
            }
        }

        const left = frames[framePointer];
        const right = frames[framePointer + 1];

        const from = left.value;
        const to = right.value;

        const segStart = left.offset;
        const segEnd = right.offset;
        const segSpan = segEnd - segStart;

        if (segSpan <= 0) {
            return;
        }

        const u = TUtil.limit((p - segStart) / segSpan, 0, 1);
        const value = TModelUtil.morph(originalKey, from, to, u);

        const remainingSteps = right.steps;

        if (!TUtil.isDefined(remainingSteps) || remainingSteps <= 0) {
            return {
                value,
                framePointer,
                step: right.segmentSteps,
                steps: right.segmentSteps,
                from,
                to,
                interval: right.interval,
                easing: right.easing,
                valuePointer: right.valuePointer ?? left.valuePointer ?? 0,
                cycle: right.cycle ?? left.cycle ?? 0,
                status: right.done ? "finished" : "playing"
            };
        }

        let localStep = Math.round(u * remainingSteps);
        localStep = TUtil.limit(localStep, 0, remainingSteps);

        const stepOffset = right.stepOffset || 0;
        const segmentSteps = right.segmentSteps ?? (stepOffset + remainingSteps);

        const step = TUtil.limit(stepOffset + localStep, 0, segmentSteps);

        return {
            value,
            step,
            steps: segmentSteps,
            from,
            to,
            interval: right.interval,
            easing: right.easing,
            valuePointer: right.valuePointer ?? left.valuePointer ?? 0,
            cycle: right.cycle ?? left.cycle ?? 0,
            status: right.done ? "finished" : "playing"
        };
    }

    static detachAnimationsOnDeleteDom(tmodel) {
        const recordMap = getAnimationManager().recordMap;
        const pauseKeys = new Set();
        const catchupKeys = new Set();

        for (const [, record] of recordMap) {
            if (record.tmodel !== tmodel) {
                continue;
            }

            if (ScheduleUtil.shouldPauseTarget(tmodel, record.originalKey)) {
                pauseKeys.add(record.originalKey);
            } else {
                catchupKeys.add(record.originalKey);
            }
        }
        
        if (pauseKeys.size) {         
            AnimationUtil.addToUpdatingTargets(tmodel, pauseKeys);
        }

        if (catchupKeys.size) {
            AnimationUtil.addToNODomUpdatingTargets(tmodel, catchupKeys);
        }

        AnimationUtil.deleteDetachedRecords(tmodel, new Set([...pauseKeys, ...catchupKeys]));
    }
    
    static deleteDetachedRecords(tmodel, keys) {
        const recordMap = getAnimationManager().recordMap;

        for (const [recId, record] of recordMap) {
            if (record.tmodel !== tmodel) {
                continue;
            }

            if (!keys.has(record.originalKey)) {
                continue;
            }

            record.status = 'detached';

            try {
                record.anim.cancel();
            } catch {}

            tmodel.removeFromAnimatingMap(record.originalKey);
            recordMap.delete(recId);
        }

        tmodel.clearAnimatingMap();
        tmodel.lastBatch = undefined;
        tmodel.finalKeyframe = undefined;
        tmodel.finalRawFrame = undefined;
    }
    
    static rebaseCutBatchMeta(tmodel, batch) {
        if (!batch || !batch.frames?.length) {
            return;
        }

        for (const [cleanKey, originalKeys] of Object.entries(batch.keyMap)) {
            for (const originalKey of originalKeys) {
                const targetValue = tmodel.targetValues[originalKey];

                if (!targetValue || targetValue.epoch !== batch.targetValueEpochs?.[originalKey]) {
                    continue;
                }

                const currentStep = targetValue.step || 0;

                for (let i = 1; i < batch.frames.length; i++) {
                    const frame = batch.frames[i];

                    if (getAnimationManager().getAt(frame, cleanKey) === undefined) {
                        continue;
                    }

                    const meta = frame.keyMeta?.get(cleanKey);

                    if (!meta || !TUtil.isDefined(meta.steps)) {
                        continue;
                    }

                    const oldOffset = meta.stepOffset || 0;
                    const oldTotal = oldOffset + meta.steps;

                    if (currentStep > oldOffset && currentStep < oldTotal) {
                        meta.stepOffset = currentStep;
                        meta.steps = oldTotal - currentStep;
                    }

                    break;
                }
            }
        }
    }

    static removeCleanKeyFromBatch(batch, cleanKey) {
        if (!batch) {
            return false;
        }

        const previousDuration = batch.totalDuration || 0;
        let removed = false;

        for (const frame of batch.frames) {
            if (frame.tfMap[cleanKey] !== undefined || frame.styleMap[cleanKey] !== undefined) {
                removed = true;
            }

            delete frame.tfMap[cleanKey];
            delete frame.styleMap[cleanKey];
            frame.keyMeta?.delete(cleanKey);
        }

        for (const key of batch.keyMap[cleanKey] ?? []) {
            delete batch.targetValueEpochs?.[key];
        }
        delete batch.keyMap[cleanKey];

        batch.frames = batch.frames.filter(frame => {
            return Object.keys(frame.tfMap).length ||
                   Object.keys(frame.styleMap).length;
        });

        batch.frames.sort((a, b) => a.keyTime - b.keyTime);

        batch.totalDuration = batch.frames.length
            ? Math.max(previousDuration, ...batch.frames.map(frame => frame.keyTime))
            : 0;

        return removed;
    }
    
    static syncListTargetSegment(targetValue, result) {
        if (!targetValue?.valueList?.length) {
            return;
        }

        const maxPointer = targetValue.valueList.length - 1;
        const pointer = TUtil.limit(result.valuePointer ?? targetValue.valuePointer ?? 1, 1, maxPointer);
        const segmentIndex = pointer - 1;

        targetValue.valuePointer = pointer;
        targetValue.initialValue = targetValue.valueList[segmentIndex];
        targetValue.value = targetValue.valueList[pointer];

        if (targetValue.stepList?.length) {
            targetValue.steps = targetValue.stepList[segmentIndex % targetValue.stepList.length];
        }

        if (targetValue.intervalList?.length) {
            targetValue.interval = targetValue.intervalList[segmentIndex % targetValue.intervalList.length];
        }

        if (targetValue.easingList?.length) {
            targetValue.easing = targetValue.easingList[segmentIndex % targetValue.easingList.length];
        }
    }

    static handleWebAnimationAPI(tmodel, cleanKey, key, targetValue, from, to, valuePointer, step, steps, interval, timeShift, skipStartFrame = false, replaceExistingKey = true) {   
        // Frame ownership is fixed here, not when the batch is submitted or rebased.
        const targetValueEpoch = targetValue.epoch;

        const batch = (tmodel.waapiBatch ||= {
            frames: [],
            easing: undefined,            
            keyMap: {},
            targetValueEpochs: {},
            totalDuration: 0
        });
        
        let replacedExistingKey = false;
        
        if (replaceExistingKey) {
            const replacedKeys = [...(batch.keyMap[cleanKey] ?? [])]
                .filter(oldKey => oldKey !== key)
                .map(oldKey => [oldKey, batch.targetValueEpochs?.[oldKey]]);

            replacedExistingKey = AnimationUtil.removeCleanKeyFromBatch(batch, cleanKey);

            for (const [oldKey, oldEpoch] of replacedKeys) {
                const oldTarget = tmodel.targetValues[oldKey];

                if (!oldTarget || oldTarget.epoch !== oldEpoch) {
                    continue;
                }

                tmodel.removeFromAnimatingMap(oldKey);

                if (!tmodel.isTargetUpdating(oldKey)) {
                    continue;
                }

                oldTarget.step = tmodel.getTargetSteps(oldKey);

                if (oldTarget.valueList?.length) {
                    oldTarget.valuePointer = oldTarget.valueList.length;
                }

                if (!oldTarget.isImperative && targetValue.isImperative) {
                    AnimationUtil.retireInterruptedTarget(tmodel, oldKey);
                } else {
                    getTargetManager().fireOnEnd(tmodel, oldKey);
                }
            }

            if (replacedExistingKey) {
                timeShift = 0;
            }
        }

        // A conflict callback may replace this execution while its frames are being built.
        if (tmodel.targetValues[key] !== targetValue || targetValue.epoch !== targetValueEpoch) {
            return 0;
        }
        
        const isTransform = TargetData.isTransformKey(cleanKey);

        const getFrameAtTime = (t) => {
            const shifted = Math.max(0, t + timeShift);

            for (let i = 0; i < batch.frames.length; i++) {
                const frame = batch.frames[i];
                if (Math.abs(frame.keyTime - shifted) < 0.0001) {
                    return frame;
                }
            }
            const frame = { keyTime: shifted, tfMap: {}, styleMap: {}, keyMeta: new Map() };
            batch.frames.push(frame);
            return frame;
        };

        const setFrameValue = (frame, value) => {
            if (isTransform) {
                frame.tfMap[cleanKey] = value;
            } else {
                frame.styleMap[cleanKey] = value;
            }
        };

        let keyDuration = 0;

        if (targetValue.valueList && targetValue.valueList.length) {
            const valueList = targetValue.valueList;
            const stepList = targetValue.stepList || [1];
            const intervalList = targetValue.intervalList || [interval || 8];

            const cycles = targetValue.cycles ?? 1;
            let cycle = targetValue.cycle ?? 0;
            let pointer = valuePointer;
            
            if (!skipStartFrame) {
                const frame0 = getFrameAtTime(0);
                setFrameValue(frame0, from);

                frame0.keyMeta.set(cleanKey, {
                    steps: 0,
                    segmentSteps: steps || targetValue.steps || 0,
                    interval: interval || targetValue.interval || 8,
                    stepOffset: step || 0,
                    valuePointer: valuePointer ?? targetValue.valuePointer ?? 1,
                    cycle: targetValue.cycle ?? 0
                });
            }

            while (cycle < cycles) {
                for (let i = pointer; i < valueList.length; i++) {
                    const segmentSteps = stepList[(i - 1) % stepList.length];
                    const intervalValue = intervalList[(i - 1) % intervalList.length] || 8;

                    const stepOffset = cycle === (targetValue.cycle ?? 0) && i === valuePointer ? step : 0;

                    const remainingSteps = Math.max(segmentSteps - stepOffset, 0);

                    if (remainingSteps <= 0) {
                        continue;
                    }

                    const duration = remainingSteps * intervalValue;
                    keyDuration += duration;

                    const frame = getFrameAtTime(keyDuration);
                    setFrameValue(frame, valueList[i]);
                    
                    frame.keyMeta.set(cleanKey, {
                        steps: remainingSteps,
                        segmentSteps,
                        interval: intervalValue,
                        stepOffset,
                        valuePointer: i,
                        cycle
                    });
                }

                cycle++;
                pointer = 1;
            }
        } else {
            interval = interval || 8;

            const remainingSteps = Math.max(steps - step, 0);

            if (remainingSteps <= 0) {
                tmodel.val(key, to);
                targetValue.step = steps;
            }

            keyDuration = remainingSteps * interval;

            if (!skipStartFrame) {
                const frame0 = getFrameAtTime(0);
                setFrameValue(frame0, from);
            }

            const frame1 = getFrameAtTime(keyDuration);

            setFrameValue(frame1, to);

            frame1.keyMeta.set(cleanKey, {
               steps: remainingSteps,
               segmentSteps: steps,
               interval,
               stepOffset: step,
               valuePointer: 0,
               cycle: targetValue.cycle ?? 0
            });
        }

        if (keyDuration <= 0) {
            tmodel.removeFromUpdatingTargets(key);
            return 0;
        }

        if (tmodel.getTargetEasing(key)) {
            batch.easing = tmodel.getTargetEasing(key);
        }

        batch.totalDuration = Math.max(0, batch.totalDuration, timeShift + keyDuration);

        (batch.keyMap[cleanKey] ||= new Set()).add(key);
        (batch.targetValueEpochs ||= {})[key] = targetValueEpoch;

        tmodel.removeFromUpdatingTargets(key);
        tmodel.addToAnimatingMap(key);

        return keyDuration;
    }
}

export { AnimationUtil };