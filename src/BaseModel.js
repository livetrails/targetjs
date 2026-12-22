import { App, getRunScheduler, getAnimationManager, getDomTModelById, getEvents, getManager } from "./App.js";
import { TargetExecutor } from "./TargetExecutor.js";
import { TUtil } from "./TUtil.js";
import { TargetParser } from "./TargetParser.js" ;
import { TargetUtil } from "./TargetUtil.js";
import { TModelUtil } from "./TModelUtil.js";
import { TargetData } from "./TargetData.js";
import { $Dom } from "./$Dom.js";
import { Easing } from "./Easing.js";

/**
 * It provides the target state and associated logic to the TModel.
 */
class BaseModel {
    constructor(type, targets, oid, options = {}) {
        if (typeof type === 'object' && typeof targets === 'undefined') {
            targets = type;
            type = "";
        }

        this.restoringRuntime = options.restoringRuntime === true;
        this.restoredUsesExistingDom = options.usesExistingDom === true;
        this.targetDefinitions = TUtil.cloneTargetDefinition(targets);
        this.targets = Object.assign({}, targets);
        oid = oid || this.targets.id;
        
        if (!TUtil.isDefined(oid)) {
            this.type = this.targets.otype || type || 'blank';
            
            const uniqueId = App.getOid(this.type);
            this.oid = uniqueId.oid;
            this.oidNum = uniqueId.num;
        } else {
            App.getOid(oid);
            this.type = oid;
            this.oid = oid;
            this.oidNum = 0;
        }
                
        if (!targets?.sourceDom && TUtil.isDefined(oid)) {
            this.originalId = oid;
        }        
        
        this._state = {};
    }

    state() {
        return this._state;
    }

    get targetValues() { return this.state().targetValues ??= {}; }
    get actualValues() { return this.state().actualValues ??= {}; }
    get lastActualValues() { return this.state().lastActualValues ??= {}; }
    get activeTargetList() { return this.state().activeTargetList ??= []; }
    get activeTargetMap() { return this.state().activeTargetMap ??= {}; }
    get updatingTargetList() { return this.state().updatingTargetList ??= []; }
    get updatingTargetMap() { return this.state().updatingTargetMap ??= {}; }
    get fetchActionTargetList() { return this.state().fetchActionTargetList ??= []; } 
    get targetMethodMap() { return this.state().targetMethodMap ??= {}; }
    get targetExecutionCount() { return this.state().targetExecutionCount ??= 0; }
    set targetExecutionCount(val) { this.state().targetExecutionCount = val; }
    get addedChildren() { return this.state().addedChildren ??= []; }
    get deletedChildren() { return this.state().deletedChildren ??= []; }
    get movedChildren() { return this.state().movedChildren ??= []; }
    get lastChildrenUpdate() { return this.state().lastChildrenUpdate ??= { additions: [], deletions: [] }; }
    get visibleChildren() { return this.state().visibleChildren ??= []; }
    get passiveTargetList() { return this.state().passiveTargetList ??= []; }
    get passiveTargetMap() { return this.state().passiveTargetMap ??= {}; }
    
    set targetValues(val) { this.state().targetValues = val; }
    set actualValues(val) { this.state().actualValues = val; }
    set activeTargetMap(val) { this.state().activeTargetMap = val; }
    set activeTargetList(val) { this.state().activeTargetList = val; }
    set updatingTargetMap(val) { this.state().updatingTargetMap = val; }
    set updatingTargetList(val) { this.state().updatingTargetList = val; }
    set passiveTargetList(val) { this.state().passiveTargetList = val; }
    set passiveTargetMap(val) { this.state().passiveTargetMap = val; }    

    getParent() {
        return this.parent;
    }

    initTargets() {
        this.targetsVersion = 1;
        this.originalTargetNames = Object.keys(this.targets).filter(key => !TargetData.excludedTargetKeys.has(key));

        this.functionTargetNames = [];
        this.allTargetMap = {};

        if (!this.restoringRuntime && TUtil.isDefined(this.originalId) && getDomTModelById(this.originalId)) {
            TUtil.mergeTargets(getDomTModelById(this.originalId), this);
            this.toDiscard = true;
            return;
        }

        this.actualValues = TargetData.defaultActualValues();
        this.targetValues = {};
        this.activeTargetMap = {};
        this.activeTargetList = [];

        this.originalTargetNames = Object.keys(this.targets).filter(key => !TargetData.excludedTargetKeys.has(key))
            .map(key => key.startsWith('_') ? key.slice(1) : key);

        const hasDomTarget = this.originalTargetNames.includes('$dom');
        const domExists = this.restoringRuntime ? this.restoredUsesExistingDom || hasDomTarget : Boolean($Dom.query(`#${this.oid}`) || hasDomTarget);

        if (!domExists && !this.excludeDefaultStyling()) {
            Object.entries(TargetData.defaultTargetStyles).forEach(([key, value]) => {
                if (!(key in this.targets)) {
                    this.targets[key] = value;
                }
            });

            if (this.targets.canHaveDom !== false && !TUtil.isDefined(this.targets.domHolder)) {
                this.targets.domHolder = true;
            }
        } else if (domExists) {
            this.targets.domIsland = true;

            if (!TUtil.isDefined(this.targets.reuseDomDefinition)) {
                this.targets.reuseDomDefinition = true;
                this.targets.domHolder = true;

                if (!TUtil.isDefined(this.targets.excludeXYCalc)) {
                    this.targets.excludeXYCalc = true;
                }

                if (!TUtil.isDefined(this.targets.x)) {
                    this.targets.excludeX = true;
                }

                if (!TUtil.isDefined(this.targets.y)) {
                    this.targets.excludeY = true;
                }

                if (!TUtil.isDefined(this.targets.position)) {
                    this.targets.position = 'relative';
                }
            }
        }

        Object.keys(this.targets).filter(key => !TargetData.excludedTargetKeys.has(key)).forEach((key, keyIndex) => {
            this.processNewTarget(key, keyIndex);
        });
    }

    processNewTarget(key, keyIndex) {
        this.targetsVersion++;

        const cleanKey = TargetUtil.getTargetName(key);
        let target = this.targets[key];
        
        if (!TUtil.isDefined(target)) {
            this.delVal(key);
            return;
        }
        
        if (target.loop === 'passive' || typeof target.loop === 'function') {
            if (!this.passiveTargetMap[key]) {
                this.passiveTargetMap[key] = true;
                this.passiveTargetList.push(key);
            }
        }
        
        const targetType = typeof target;

        const isInactiveKey = key.startsWith('_') || key.endsWith('$');
        
        let needsTargetExecution = TargetData.mustExecuteTargets[cleanKey] || isInactiveKey ||
            (targetType !== 'string' && targetType !== 'number' && targetType !== 'boolean');

        const isExternalEvent = !!TargetData.allEventMap[cleanKey];
        const isInternalEvent = !!TargetData.internalEventMap[cleanKey];

        if ((targetType !== 'object' || Array.isArray(target)) && needsTargetExecution) {
            target = TargetUtil.wrapTarget(this, target, key);
        }

        let doesNextTargetUsePrevValue = false;
        if (TUtil.isDefined(keyIndex) && !TargetData.controlTargetMap[cleanKey]) {
            const prevKey = keyIndex > 0 ? this.originalTargetNames[keyIndex - 1] : undefined;
            const nextKey = keyIndex < this.originalTargetNames.length - 1 ? this.originalTargetNames[keyIndex + 1] : undefined;
            doesNextTargetUsePrevValue = nextKey && nextKey.endsWith('$') ? true : false;
            
            if (doesNextTargetUsePrevValue
                || isInactiveKey 
                || isExternalEvent 
                || isInternalEvent 
                || targetType === 'object'
                || targetType === 'function'
            ) { 
                if (!TUtil.isDefined(target.value) && !TargetParser.isChildObjectTarget(key, target) && !TargetParser.isIntervalTarget(target)) {
                    needsTargetExecution = true;

                    const value = typeof target === 'object' && target !== null && !Array.isArray(target) ? { ...target } : target; 
                    target = TargetUtil.wrapTarget(this, value, key);

                    for (const name of TargetData.lifecycleCallbackSet) {
                        if (Object.hasOwn(value, name)) {
                            target[name] = value[name];
                            delete value[name];
                        }
                    }
                }
                TargetUtil.bindTarget(this, key, prevKey, nextKey, keyIndex);              
            }
        }
        
        if (key.startsWith('_')) {
            const k = key.slice(1);
            if (this.targets[key]) {
                this.targets[k] = this.targets[key];
            }      

            delete this.targets[key];
            key = k;
            target = this.targets[k];
        }
                
        if (isExternalEvent) { 
            this.externalEventMap ||= new Map();
            this.externalEventMap.set(cleanKey, true);
            target.active = false;
        }

        if (isInternalEvent) {
            this.internalEventMap ||= new Map();
            this.internalEventMap.set(cleanKey, true);
            target.active = false;
        }
        
        this.allTargetMap[cleanKey] = key;

        if (isInactiveKey) {
            this.targets[key].active = false;
        }     
        
        if (TargetData.requiresDom(cleanKey)) {
            // canTargetBeActivated waits for attachment via onDomReady.
            // Preserve active so retryDomTargets can start an immediate target.
            this.addOnDomTarget(key);
        }

        if (TargetData.bypassInitialProcessingTargetMap[cleanKey]) {
            return;
        }     

        if (TUtil.isDefined(target.initialValue)) {
            this.val(key, target.initialValue);            
        }
        
        if (target.active !== false || TUtil.isDefined(target.initialValue)) {  
            this.addToStyleTargetList(key);
        }

        if (TargetParser.isIntervalTarget(target)) {
            target.cycles = 2;
            target.isInterval = true;
        } else if (!needsTargetExecution) {    
            this.val(cleanKey, TUtil.isDefined(target?.value) ? target.value : target );
            return;
        }
        
        if (target.active !== false && this.canTargetBeActivated(key)) {
            this.addToActiveTargets(key);
        }
        
        this.functionTargetNames.push(key);
    }

    excludeDefaultStyling() {
        return this.targets['defaultStyling'] === false || this.excludeStyling() || (this.reuseDomDefinition() && !this.allStyleTargetMap);
    }    
    
    canTargetBeActivated(key, allowActive = false) {
        const onDomReady = this.targets.onDomReady;

        if (onDomReady) {
            const source = onDomReady.value ?? onDomReady;
            const value = typeof source === 'function' ? source.call(this) : source;
            const included = Array.isArray(value) ? value.includes(key) : value === key;

            if (included && !this.hasDom()) {
                return false;
            }
        }

        return allowActive || !this.activeTargetMap[key];
    }
    
    addOnDomTarget(key) {
        let onDomReady = this.targets.onDomReady;

        if (!onDomReady) {
            this.targets.onDomReady = {
                value: [key],
                active: false
            };

            this.processNewTarget('onDomReady');
            return;
        }

        // Preserve an existing readiness rule, including a single name or a
        // dynamic list. Never mutate a list shared by other model instances.
        const source = onDomReady.value ?? onDomReady;
        const include = value => {
            const names = Array.isArray(value) ? value : value ? [value] : [];
            return names.includes(key) ? names : [...names, key];
        };
        const value = typeof source === 'function'
            ? function() { return include(source.call(this)); }
            : include(source);
        this.targets.onDomReady = Object.hasOwn(onDomReady, 'value') ? { ...onDomReady, value } : value;
    }
    
    addToStyleTargetList(key, enforce) {
        
        key = TargetUtil.getTargetName(key);

        if (!enforce && (this.excludeStyling() || this.targets[`exclude${TUtil.capitalizeFirstLetter(key)}`])) {
            return;
        }
        
        const isAsyncStyleTarget = TargetData.asyncStyleTargetMap[key];
        const isAttributeTarget = TargetData.attributeTargetMap[key];     

        if (isAsyncStyleTarget || isAttributeTarget) {
            if (!this.asyncStyleTargetMap?.has(key)) {
                this.asyncStyleTargetMap ||= new Map();
                this.asyncStyleTargetMap.set(key, true);                 
            }
                      
        } else if (this.isStyleTarget(key)) {
            let styleFlag = true;
            if (TargetData.transformMap[key]) {
                if (this.getParent() && !this.isDomIsland()) {
                    this.calcAbsolutePosition(this.getX(), this.getY());
                }

                styleFlag = this.tfMap[key] !== TModelUtil.getTransformValue(this, key);
            } else if (key === 'width' || key === 'height') {
                if (this.styleMap[key] === this.val(key)) {
                    styleFlag = false;
                }
            } else if (key === 'dim') {
                const dim = this.val('dim');
                if (this.styleMap.width === dim && this.styleMap.height === dim) {
                    styleFlag = false;
                }
            } else if (TUtil.isDefined(this.val(key)) && this.styleMap[key] === this.val(key)) {
                styleFlag = false;
            } 

            if (styleFlag && !this.styleTargetMap?.has(key)) {
                this.styleTargetMap ||= new Map();
                this.styleTargetMap.set(key, true);                
            }
        }

        if (TargetData.styleSet.has(key) && !this.allStyleTargetMap?.has(key)) {
            this.allStyleTargetMap ||= new Map();
            this.allStyleTargetMap.set(key, true);
        }
    }
   
    isStyleTarget(key) {
        return TargetData.styleTargetMap[key];
    }
    
    removeTarget(key) {
        delete this.targetDefinitions[key];
        delete this.targets[key];

        this.removeFromActiveTargets(key);
        this.removeFromUpdatingTargets(key);
        delete this.targetValues[key];
    }

    addTarget(key, value) {
        this.addTargets({ [key]: value });
    }

    addTargets(targets) {
        const definitions = TUtil.cloneTargetDefinition(targets);

        for (const key of Object.keys(definitions)) {
            this.targetDefinitions[key] = definitions[key];
        }

        Object.keys(targets).forEach(key => {
            this.targets[key] = targets[key];
            this.removeFromUpdatingTargets(key);

            if (!this.originalTargetNames.includes(key)) {
                this.originalTargetNames.push(key);
            }

            const keyIndex = this.originalTargetNames.indexOf(key);
            this.processNewTarget(key, keyIndex);
        });

        if (this.hasDom()) {
            getEvents().attachEvents([this]);
        }

        getRunScheduler()?.schedule(1, `addTargets-${this.oid}`);
    }
        
    getTargetStepPercent(key, step, steps) {
        step = !TUtil.isDefined(step) ? this.getTargetStep(key) : step;
        return steps ? step / steps : 1;
    }

    resetTargetStep(key) {
        if (this.targetValues[key]) {
            this.targetValues[key].step = 0;
        }

        return this;
    }
    
    resetTargetExecutionFlag(key) {
        if (this.targetValues[key]) {
            this.targetValues[key].executionFlag = false;
        }

        return this;
    }

    resetTargetCycle(key) {
        if (this.targetValues[key]) {
            this.targetValues[key].cycle = 0;
        }

        return this;
    }

    resetTargetInitialValue(key) {
        if (this.targetValues[key]) {
            this.targetValues[key].initialValue = undefined;
        }

        return this;
    }
    
    addTargetToStatusList(key) {
        const targetValue = this.targetValues[key];

        if (!targetValue) {
            return;
        }

        if (targetValue.status === 'fetching') {
            this.removeFromActiveTargets(key);
            this.removeFromUpdatingTargets(key);
            this.getParent()?.addToActiveChildren(this);
            return;
        }

        if (this.isTargetUpdating(key)) {
            this.addToUpdatingTargets(key);
            this.removeFromActiveTargets(key);
            return;
        }

        if (this.isTargetActive(key)) {
            this.addToActiveTargets(key);
            this.removeFromUpdatingTargets(key);
            return;
        }

        this.removeFromActiveTargets(key);
        this.removeFromUpdatingTargets(key);
    }
    
    setTargetStatus(key, status) {
        const targetValue = this.targetValues[key];

        if (!targetValue) {
            return;
        }

        const oldStatus = targetValue.status;

        if (status === 'done' && oldStatus !== 'done' && oldStatus !== 'complete' && !targetValue.resetFlag) {
            targetValue.completeCount++;
            targetValue.completeTime = TUtil.now();
        }

        targetValue.resetFlag = false;
        targetValue.status = status;

        this.addTargetToStatusList(key);
    }
    
    getTargetStatus(key) {
        return this.targetValues[key]?.status ?? '';
    }

    isTargetActive(key) {
        return this.targetValues[key]?.status === 'active';
    }
    
    isTargetUpdating(key) {
        return this.targetValues[key]?.status === 'updating';
    }

    isTargetDone(key) {
        return this.targetValues[key]?.status === 'done';
    }

    isTargetComplete(key) {
        return this.targetValues[key]?.status === 'complete' ? true : this.targetValues[key] === undefined ? undefined : false;
    }
    
    isTargetTreeComplete(key, completionScope) {
        return TargetUtil.isTargetTreeComplete(this, key, completionScope) === true;
    }
    
    isTargetVisibleTreeComplete(key) {
        return this.isTargetTreeComplete(key, 'visible');
    }
    
    isTargetFullyCompleted(key) {
        return TargetUtil.isTargetFullyCompleted(this, key) === true;
    }
    
    arePreviousTargetsComplete(key) {
        return TargetUtil.arePreviousTargetsComplete(this, key) === true;
    }
    
    cleanupTarget(key) {
        TargetUtil.cleanupTarget(this, key);
    }
    
    isComplete() {
        return TargetUtil.isTModelComplete(this);
    }
    
    isExecuted(key) {
        return this.targetValues[key] && this.targetValues[key].executionFlag;
    }
    
    neverExecuted(key) {
        return !this.targetValues[key];
    }

    isTargetImperative(key) {
        return this.targetValues[key] ? this.targetValues[key].isImperative : false;
    }

    getTargetExecutionCount(key) {
        return this.targetValues[key] ? this.targetValues[key].executionCount : 0;
    }

    setTargetComplete(key) {
        if (this.targetValues[key]) {
            this.targetValues[key].status = 'complete';
        }
    }

    isTargetEnabled(key) {
        const target = this.targets[key];

        if (!TUtil.isDefined(target)) {
            return false;
        }

        const enabledOn = target.enabledOn;

        if (typeof enabledOn === "function") {
            this.setTargetMethodName(key, "enabledOn");
            return !!enabledOn.call(this);
        }

        return enabledOn !== false;
    }

    doesTargetEqualActual(key) {
        if (this.targetValues[key]) {
            const deepEquality = this.targets[key] ? this.targets[key].deepEquality : false;
            return deepEquality ? TUtil.areEqual(this.getTargetValue(key), this.val(key), deepEquality) : this.getTargetValue(key) === this.val(key);
        }

        return false;
    }

    getTargetValue(key) {
        const targetValue = this.targetValues[key];

        if (targetValue !== undefined) {
            const value = targetValue.value;
            return typeof value === 'function' ? value.call(this) : value;
        }

        const target = this.targets[key];

        if (target === undefined) {
            return undefined;
        }

        const value = target && typeof target === 'object' && Object.prototype.hasOwnProperty.call(target, 'value') ? target.value : target;

        return typeof value === 'function' ? value.call(this) : value;
    }

    getTargetStep(key) {
        return this.targetValues[key] ? this.targetValues[key].step : 0;
    }

    getScheduleTimeStamp(key) {
        return this.targetValues[key]?.scheduleTimeStamp;
    }

    isScheduledPending(key) {
        const remainingTime = this.getScheduleRemainingTime(key);

        if (TUtil.isDefined(remainingTime)) {
            return remainingTime > 0;
        }

        const lastScheduledTime = this.getScheduleTimeStamp(key); 
        const interval = this.getTargetInterval(key);

        return TUtil.isDefined(lastScheduledTime) && lastScheduledTime + interval > TUtil.now();
    }
    
    getScheduleRemainingTime(key) {
        return this.targetValues[key]?.scheduleRemainingTime;
    }

    setScheduleRemainingTime(key, value) {
        const targetValue = this.targetValues[key];

        if (!targetValue) {
            return;
        }

        targetValue.scheduleRemainingTime = value;
    }

    resetScheduleRemainingTime(key) {
        const targetValue = this.targetValues[key];

        if (!targetValue) {
            return;
        }

        targetValue.scheduleRemainingTime = undefined;
    }

    setScheduleTimeStamp(key, value) {
        const targetValue = this.targetValues[key];

        if (!targetValue) {
            return;
        }

        targetValue.scheduleTimeStamp = value;
    }

    resetScheduleTimeStamp(key) {
        const targetValue = this.targetValues[key];

        if (!targetValue) {
            return;
        }

        targetValue.scheduleTimeStamp = undefined;
    }

    isTargetInLoop(key) {
        const t = this.targets[key];
        if (!t) {
            return false;
        }

        const loop = (typeof t.loop === 'function') ? t.loop.call(this, key) : t.loop;

        return loop === true;
    }

    isTargetPassiveLoop(key) {
        const t = this.targets[key];
        if (!t) {
            return false;
        }

        const loop = (typeof t.loop === 'function') ? t.loop.call(this, key) : t.loop;

        return loop === 'passive';
    }
    
    shouldScheduleRun(key) {
        const t = this.targets[key];
        if (!t) {
            return false;
        }

        if (t.triggerRerun !== undefined) {
            return !!t.triggerRerun;
        }

        const loop = (typeof t.loop === 'function') ? t.loop.call(this, key) : t.loop;

        if (loop === 'passive') {
            const values = TargetParser.getValueStepsCycles(this, key);
            const nextValue = values[0];
            const currentTargetValue = this.targetValues[key]?.passiveDesiredValue ?? this.getTargetValue(key);

            return !TUtil.areEqual(nextValue, currentTargetValue, t.deepEquality ?? false);
        }

        return true;
    }

    activateChangedPassiveTargets() {
        if (!this.passiveTargetList?.length) {
            return false;
        }

        let activated = false;

        for (const key of this.passiveTargetList) {
            if (!this.isTargetPassiveLoop(key)) {
                continue;
            }
            
            if (!this.shouldScheduleRun(key) || !this.canTargetBeActivated(key)) {
                continue;
            }

            const remainingSteps = this.isTargetUpdating(key) ? Math.max(1, this.getTargetSteps(key) - this.getTargetStep(key)) : undefined;

            if (this.animatingMap?.has(key)) {
                getAnimationManager().cancelKey(this, key);
            }
            
            this.activateTarget(key);

            if (remainingSteps !== undefined) {
                this.targetValues[key].passiveRetargetSteps = remainingSteps;
            }
            
            activated = true;
        }

        return activated;
    }

    getTargetInitialValue(key) {
        return this.targetValues[key]?.initialValue;
    }

    getLastUpdate(key) {
        return this.targetValues[key]?.lastUpdate;
    }
    
    getDimLastUpdate() {
        return Math.max(
            this.getLastUpdate('width') ?? 0,
            this.getLastUpdate('height') ?? 0,
            this.getLastUpdate('dim') ?? 0,
            this.domHeightTimestamp ?? 0,
            this.domWidthTimestamp ?? 0
        );
    }
    
    getTargetActivationTime(key) {
        return this.targetValues[key]?.activationTime ?? 0;
    }
    
    getTargetCreationTime(key) {
        return this.targetValues[key] ? this.targetValues[key].creationTime : undefined;
    }

    incrementTargetStep(key, now, lastUpdate, interval, steps) {
        const targetValue = this.targetValues[key];
        if (!targetValue) {
            return;
        }

        const stepInterval = interval || 8;
        
        const elapsed = now - lastUpdate;
        const stepIncrement = Math.max(1, Math.floor(elapsed / stepInterval));

        targetValue.step = Math.min(steps, targetValue.step + stepIncrement);

        return targetValue.step;        
    }
    
    getTargetEasing(key) {
        const easing = this.targetValues[key]?.easing;
        const target = this.targets[key];
        if (!target) {
            return easing;
        }
        
        return typeof target.easing === 'function' ? target.easing.call(this, this.getTargetCycle(key)) : easing;
    }

    getTargetInterval(key) {
        const interval = this.targetValues[key]?.interval ?? 0;
        const target = this.targets[key];
        if (!target) {
            return interval;
        }
        
        return typeof target.interval === 'function' ? target.interval.call(this, this.getTargetCycle(key)) : interval;        
    }    
    
    getTargetSteps(key) {
        const steps = this.targetValues[key]?.steps  ?? 0;
        const target = this.targets[key];
        if (!target) {
            return steps;
        }
        
        return typeof target.steps === 'function' ? target.steps.call(this, this.getTargetCycle(key)) : steps;
    }

    getTargetCycles(key) {
        const cycles = this.targetValues[key]?.cycles ?? 1;
        const target = this.targets[key];
        if (!target) {
            return cycles;
        }
        
        return typeof target.cycles === 'function' ? target.cycles.call(this, this.getTargetCycle(key), cycles) : cycles;
    }

    getTargetCycle(key) {
        return this.targetValues[key]?.cycle ?? 0;
    }
    
    getValueListPointer(key) {
        return this.targetValues[key]?.valuePointer ?? 1;
    }    

    incrementTargetCycle(key) {
        if (this.targetValues[key]) {
            this.targetValues[key].cycle++;
        }
    }
    
    incrementValueListPointer(key) {
        if (this.targetValues[key]) {
            this.targetValues[key].valuePointer++;
        }
    }    

    setTargetInterval(key, value) {
        if (this.targetValues[key]) {
            this.targetValues[key].interval = value;
        }
        return this.targetValues[key].interval;
    }

    setTargetInitialValue(key, value) {
        if (this.targetValues[key]) {
            this.targetValues[key].initialValue = value;
        }
    }

    setLastUpdate(key) {
        if (this.targetValues[key]) {
            this.targetValues[key].lastUpdate = TUtil.now();
            this.targetValues[key].updateCount++;
        }
    }

    setTarget(key, value, steps, interval, easing) {
        if (typeof key === 'object' && key !== null) {
            [value, steps, interval, easing] = [key, value, steps, interval];
            key = '';
        }

        if (easing === undefined && Easing.isEasing(interval)) {
            easing = interval;
            interval = undefined;
        }

        if (typeof key === 'string') {
            key = !key.endsWith('+') ? key + "+" : key;
        }

        const originalTargetName = TargetUtil.currentTargetName;
        const originalTModel = TargetUtil.currentTModel;
        
        if (originalTModel && originalTargetName && originalTModel !== this) {
            TargetUtil.markChildAction(originalTModel, originalTargetName, this);
        }

        this.markLayoutDirty(key);
        
        TargetExecutor.executeImperativeTarget(this, key, value, steps, interval, easing, originalTargetName, originalTModel);

        return this;
    }
    
    cancelAnimation(options = {}) {
        const { mode = "hold", commitStyle = true } = options;

        return getAnimationManager().cancelTModelAnimation(this, { mode, commitStyle });
    }
    
    hasTargetUpdates(key) {
        return key ? this.updatingTargetMap[key] === true || this.animatingMap?.has(key) : this.updatingTargetList.length > 0;
    }

    addToActiveTargets(key) {
        if (!this.activeTargetMap[key] && this.canTargetBeActivated(key)) {
            this.markLayoutDirty(key);
            this.activeTargetMap[key] = true;
            this.activeTargetList.push(key);
            this.getParent()?.addToActiveChildren(this);
        }
    }

    removeFromActiveTargets(key) { 
        if (this.activeTargetMap[key]) {
            delete this.activeTargetMap[key];
            const index = this.activeTargetList.indexOf(key);
            if (index >= 0) {
                this.activeTargetList.splice(index, 1);
            }           
        }
        if (this.activeTargetList.length === 0) {
            this.getParent()?.removeFromActiveChildren(this);
        }         
    }

    addToUpdatingTargets(key) {

        if (!this.updatingTargetMap[key]) {
            this.markLayoutDirty(key);
            this.updatingTargetMap[key] = true;
            this.updatingTargetList.push(key);
            this.getParent()?.addToUpdatingChildren(this);
        }
    }
    
    addToNoDomUpdatingTargets(key) {
        const targetValue = this.targetValues[key];

        if (!targetValue) {
            return false;
        }

        const noDomTargets = this.noDomUpdatingTargets ||= new Set();

        if (noDomTargets.has(key)) {
            return false;
        }

        targetValue.catchupAt = TUtil.now();

        noDomTargets.add(key);

        this.removeFromAnimatingMap(key);
        this.removeFromUpdatingTargets(key);
        this.resetScheduleTimeStamp(key);
        this.resetScheduleRemainingTime(key);
        
        this.getParent()?.addToUpdatingChildren(this);

        return true;
    }

    removeFromUpdatingTargets(key) {       
        if (this.updatingTargetMap[key]) {
            delete this.updatingTargetMap[key];
            const index = this.updatingTargetList.indexOf(key);
            if (index >= 0) {
                this.updatingTargetList.splice(index, 1);
            }
        }
        if (this.updatingTargetList.length === 0 && !this.noDomUpdatingTargets?.size) {
            this.getParent()?.removeFromUpdatingChildren(this);
        }
    }
    
    hasUpdatingImperativeTargets(originalTargetName) {
        const updatingList = [
            ...(this.updatingTargetList ?? []),
            ...(this.hasAnimatingTargets() ? [...this.animatingMap.keys()] : [])
        ];

        for (const target of updatingList) {
            if (!this.isTargetImperative(target)) {
                continue;
            }

            if (this.targetValues[target]?.originalTargetName === originalTargetName) {
                return true;
            }
        }

        return false;
    }

    getUpdatingImperativeTargets(originalTargetName) {
        const updatingList = [
            ...(this.updatingTargetList ?? []),
            ...(this.hasAnimatingTargets() ? [...this.animatingMap.keys()] : [])
        ];

        const targets = [];

        for (const target of updatingList) {
            if (!this.isTargetImperative(target)) {
                continue;
            }

            if (this.targetValues[target]?.originalTargetName === originalTargetName) {
                targets.push(target);
            }
        }

        return targets;
    }

    hasAnyUpdates() {
        return this.updatingTargetList.length !== 0 ||
            this.activeTargetList.length !== 0 ||
            (this.animatingMap?.size ?? 0) !== 0 ||
            (this.noDomUpdatingTargets?.size ?? 0) !== 0;
    }

    removeFromAnimatingMap(key) {
        if (this.animatingMap?.has(key)) {
            this.animatingMap.delete(key);
            if (this.animatingMap.size === 0) {
                this.getParent()?.removeFromAnimatingChildren(this);
            }
        }
    }
    
    clearAnimatingMap() {
        this.animatingMap?.clear();
        this.getParent()?.removeFromAnimatingChildren(this);
    }
    
    addToAnimatingMap(key) {
        if (this.targetValues[key]?.snapAnimation) {
            return;
        }
        this.animatingMap ||= new Map();        
        this.animatingMap.set(key, true);
        this.getParent()?.addToAnimatingChildren(this);
    }
    
    getAnimatingTargets() {
        return this.animatingMap ? [...this.animatingMap.keys()] : [];
    }
    
    isKeyAnimating(key) {
        return this.animatingMap?.has(key) ?? false;
    }

    addToUpdatingChildren(child) {
        this.updatingChildrenMap ||= new Map();
        this.updatingChildrenMap.set(child.oid, child);
    }

    removeFromUpdatingChildren(child) {
        this.updatingChildrenMap?.delete(child.oid);   
    } 
    
    addToAnimatingChildren(child) {
        this.animatingChildrenMap ||= new Map();
        this.animatingChildrenMap.set(child.oid, child);
    }
    
    removeFromAnimatingChildren(child) {
        this.animatingChildrenMap?.delete(child.oid);
    }    
    addToActiveChildren(child) {
        this.activeChildrenMap ||= new Map();
        this.activeChildrenMap.set(child.oid, child);
    }
    
    removeFromActiveChildren(child) {
        this.activeChildrenMap?.delete(child.oid); 
    }     
    
    hasActiveChildren() {
        return !!this.activeChildrenMap?.size;
    } 
    
    hasUpdatingChildren() {
        return !!this.updatingChildrenMap?.size;
    }   
    
    hasAnimatingChildren() {
        return !!this.animatingChildrenMap?.size;
    }
    
    hasAnimatingTargets() {
        return !!this.animatingMap?.size;
    }
    
    hasValidAnimation() {
        return this.hasAnimatingTargets() && this.lastBatch && this.lastBatch.totalDuration > 0;
    }

    deleteTargetValue(key) {        
        delete this.targetValues[key];
        this.addToActiveTargets(key);
        this.removeFromUpdatingTargets(key);
        
        return this;
    }
    
    clearAnimatingChildren() {
        this.animatingChildrenMap?.clear();
    }
    
    clearUpdatingChildren() {
        this.updatingChildrenMap?.clear();
    }
    
    clearActiveChildren() {
        this.activeChildrenMap?.clear();   
    }    
 
    resetTarget(key) {
        const targetValue = this.targetValues[key];
        
        if (targetValue) {
            targetValue.isImperative = false;
            targetValue.executionFlag = false;
            targetValue.scheduleTimeStamp = undefined;
            targetValue.step = 0;
            targetValue.cycle = 0;
            targetValue.steps = 0;
            targetValue.cycles = 1;
            targetValue.interval = 0;
            targetValue.status = '';
        }
        
        return this;
    }
    
    activateTargets(keys) {
        if (Array.isArray(keys)) {
            keys.forEach(key => this.activateTarget(key));
        }
    }

    // The executor consumes createChild once when the factory returns.
    activateChild(key, value, options = {}) {
        return this.activateTarget(key, value, { ...options, asChild: true });
    }

    activateTarget(key, value, options) {
        let actualValue = value;
        let actualOptions = options;

        if (value?.reset && Object.keys(value).length === 1 && !options) {
            actualValue = undefined;
            actualOptions = value;
        }

        const resetOptions = TargetUtil.getResetOptions(actualOptions);

        if (this.canTargetBeActivated(key, resetOptions.shouldReset)) {
            if (resetOptions.shouldReset) {
                TargetUtil.resetTargetState(this, key, resetOptions);
            }

            // A new activation never reuses the previous argument.
            this.val(`___${key}`, TUtil.isDefined(actualValue) ? actualValue : undefined);

            if (this.isVisible()) {
                this.markLayoutDirty(key);
            }
                                            
            const invokerTModel = TargetUtil.currentTModel;
            const invokerTargetName = TargetUtil.currentTargetName;
            
            const targetValue = this.targetValues[key] || TargetUtil.emptyValue();

            if (this.getParent() === invokerTModel) {
                TargetUtil.markChildAction(invokerTModel, invokerTargetName, this);
            }

            targetValue.invokerTModel = invokerTModel;
            targetValue.invokerTargetName = invokerTargetName;
            
            TargetUtil.disableEventBatching(invokerTModel, invokerTargetName);

            if (this.targetValues[key]) {
                // An older native animation can still be sampled or finalized
                // before this activation installs its replacement frames.
                targetValue.epoch = (targetValue.epoch ?? 0) + 1;
                targetValue.activationTime = TUtil.now();
                targetValue.lastUpdate = TUtil.now();
                targetValue.isImperative = false;
                targetValue.executionFlag = false;
                targetValue.scheduleTimeStamp = undefined;
                targetValue.step = 0;
                targetValue.cycle = 0;
                targetValue.valuePointer = Array.isArray(targetValue.valueList) ? 1 : 0;
                targetValue.initialValue = undefined;             
            } else {
                this.targetValues[key] = targetValue;
                targetValue.cycles = this.targets[key]?.cycles ?? targetValue.cycles;                
            }
            
            targetValue.onCompleteFired = false;
            targetValue.createChild = actualOptions?.asChild === true;

            this.setTargetStatus(key, 'active');

            // External activations can arrive after the last scheduler pass.
            const scheduler = getRunScheduler();
            if (scheduler && !scheduler.runningFlag) {
                scheduler.scheduleOnlyIfEarlier(0, `activate-${this.oid}-${key}`);
            }
        }

        return this;
    }
    
    manageChildTargetExecution(child) {
        return child.hasChildren() 
                || child.addedChildren.length > 0 
                || child.dirtyLayout
                || child.targetExecutionCount === 0;
    }

    setTargetMethodName(targetName, methodName) {
        if (TargetData.ignoreTargetMethodNameMap[targetName] && !this.isTargetUpdating(targetName) && !this.isTargetImperative(targetName)) {
            return;
        }

        const names = Array.isArray(methodName) ? methodName : [methodName];
        const frame = this.targetMethodMap[targetName] ||= [];
        for (const name of names) {
            if (!frame.includes(name)) {
                frame.push(name);
            }
        }

        // Capture at execution time, not when TModelManager later analyzes visible/layout nodes.
        // A second click can execute without putting the root back in hasLocationList.
        const manager = getManager();
        if (manager?.trackTargetExecution) {
            manager.recordTargetExecution(this, targetName, names);
        }
    }  
}

export { BaseModel };