import { VisibilityUtil } from "./VisibilityUtil.js";
import { BracketGenerator } from "./BracketGenerator.js";
import { TUtil } from "./TUtil.js";
import { TargetUtil } from "./TargetUtil.js";
import { TargetData } from "./TargetData.js";
import { TModelUtil } from "./TModelUtil.js";
import { ScheduleUtil } from "./ScheduleUtil.js";
import { TargetExecutor } from "./TargetExecutor.js";
import { getTargetManager, getRunScheduler, tRoot, getEvents, getManager } from "./App.js";

/*
 * It calculates the locations and dimensions of all objects and triggers the calculation of all targets. 
 * It functions as an integral part of TargetJ process cycle, playing a crucial role."
 */
class LocationManager {
    constructor() {
        this.hasLocationList = [];
        this.hasLocationMap = {};

        this.visibleChildrenLengthMap = {};
        this.updatedContainerMap = {};

        this.locationListStats = [];

        this.domIslandSet = new Set();

        this.calcBusy = false;
        this.calcQueued = false;

        this.calcEpoch = 0;
        
        this.visitedThisPass = new WeakSet();
        this.earlyVisualTargets = new Map();        
    }

    clear() {
        this.visibleChildrenLengthMap = {};
        this.updatedContainerMap = {};
        this.domIslandSet.clear();
        this.calcBusy = false;
        this.calcQueued = false;
    }

    async calculateAll(budgetMs = 8, continueCalculation = false) {
        const calcEpoch = this.calcEpoch;

        if (this.calcBusy) {
            this.calcQueued = true;
            return;
        }

        this.calcBusy = true;
        
        this.visitedThisPass = new WeakSet();
        this.earlyVisualTargets.clear();

        if (!continueCalculation) {
            this.hasLocationList.length = 0;
            this.hasLocationMap = {};
            this.locationListStats = [];
        }

        const stack = [{
            container: tRoot(),
            stage: 'init',
            children: [],
            viewport: undefined,
            index: 0
        }];

        const ctx = {
            budgetMs,
            sliceStart: TUtil.now(),
            calcEpoch
        };

        await this.processStack(stack, ctx);

        if (ctx.calcEpoch !== this.calcEpoch) {
            return;
        }

        this.processAfterStack();

        this.calcBusy = false;

        if (this.calcQueued) {
            this.calcQueued = false;
            getRunScheduler().schedule(1, "queuedLocationCalculation");
        }

        //console.log(this.locationListStats.length);
    }

    cancelCurrentCalculation() {
        this.calcEpoch++;
        this.calcBusy = false;
        this.calcQueued = false;
        
        this.earlyVisualTargets.clear();
        this.visitedThisPass = new WeakSet();        
    }

    async processStack(stack, ctx) {

        const processAfterAllChildren = job => {
            const {container} = job;

            container.adjustViewport();
            container.calcContentWidthHeight();
            if (container.$dom && !container.gpuChildrenEnabled) {
                TModelUtil.syncScrollExtent(container);
            }
            container.markLayoutComplete?.(job.layoutEpoch);

            // First layout can resolve positions or create descendants after
            // their parent's visibility check. Revisit newly retained branches.
            if (VisibilityUtil.needsBoundsRefresh(container)) {
                this.calculateVisibility(container);
                if (container.isNowVisible) {
                    this.calcQueued = true;
                }
            }
                        
            this.retryPendingTargets(container);

            container.requestParticleRender?.();
            
            container.visibilityDirty = false;
        };

        const resetDirtyLayout = job => {
            const {children, index} = job;
            const child = children[index];

            if (child) {
                if (child.getDirtyLayout() && child.isComplete()) {
                    child.removeLayoutDirty(child);
                }
            }

            job.stage = 'afterChild';
        };

        const processAfterChild = job => {
            const {container, children, viewport, index} = job;
            const child = children[index];

            if (child) {

                if (child.useContentHeight()) {
                    if (child.actualValues.height !== child.getContentHeight()) {
                        child.actualValues.height = child.getContentHeight();
                        child.markLayoutDirty('contentWidthHeight');
                    }
                    child.addToStyleTargetList('height');
                }

                if (child.useContentWidth()) {
                    if (child.actualValues.width !== child.getContentWidth()) {
                        child.actualValues.width = child.getContentWidth();
                        child.markLayoutDirty('contentWidthHeight');
                    }
                    child.addToStyleTargetList('width');
                }

                if (child.isInFlow()) {
                    if (TUtil.isNumber(child.val('appendNewLine'))) {
                        viewport.appendNewLine();
                    } else {
                        viewport.nextLocation();
                    }

                    container.calcContentWidthHeight();
                }

                if (child.externalEventMap?.size) {
                    const events = getEvents();
                    const wasPrioritized = (child.priorityProcessedEventEpoch ?? 0) > (this.priorityBatchStartEpoch ?? 0);
                    
                    if (!wasPrioritized && (child.hasEventDirty() || events.getEventType() || events.hasDelta())) {
                        this.checkExternalEvents(child);
                    }
                }

                if (child.hasEventDirty()) {
                    child.processedEventEpoch = child.eventDirtyEpoch;
                }

            }

            job.index++;

            if (job.index < job.children.length) {
                job.stage = 'child';
            }
        };

        const processChild = job => {

            const {container, children, viewport, index} = job;

            const child = children[index];

            if (!child) {
                job.index++;
                return;
            }

            if (child.isDomIsland()) {
                if (child.originWindowEpoch !== getEvents().getWindowEpoch() && child.hasDom()) {
                    child.calcAbsolutePositionFromDom();            
                    child.originWindowEpoch = getEvents().getWindowEpoch();
                }
            }

            viewport.setCurrentChild(child);
            
            if (child.isLightweightChild) {
                this.calcNextLightweightLocation(child, container, viewport);
                job.index++;
                return;
            }
            
            if (!child.getDirtyLayout() && !child.visibilityDirty && !container.visibilityDirty && !child.hasEventDirty() &&
                    !child.currentStatus && child.activeTargetList.length === 0) {

                const previousAbsX = child.absX;
                const previousAbsY = child.absY;

                this.calcNextLocation(child, container, viewport);
                       
                this.visitedThisPass.add(child);

                if (child.isIncluded() && child.activateChangedPassiveTargets()) {
                    this.calcQueued = true;
                }

                const positionChanged = child.absX !== previousAbsX || child.absY !== previousAbsY;
                const needsRefresh = child.visibilityDirty || (child.hasChildren() && child.isVisible() && positionChanged);

                if (child.getDirtyLayout()) {
                    this.calcQueued = true;
                }

                job.index++;

                if (needsRefresh && child.hasChildren()) {
                    child.visibilityDirty = true;
                    stack.push({
                        container: child,
                        stage: 'init',
                        children: [],
                        viewport: undefined,
                        index: 0
                    });
                }

                return;
                
            }

            if (child.isDomIsland()) {
                this.domIslandSet.add(child);
            }

            const previousLayoutX = child.x;
            const previousLayoutY = child.y;

            viewport.setLocation();

            if (viewport.isOverflow()) {
                viewport.overflow();
                viewport.setLocation();

                if (child.x !== previousLayoutX || child.y !== previousLayoutY) {
                    child.markLayoutDirty('overflow');
                }
            }

            if (child.isIncluded()) {
                child.activateChangedPassiveTargets();
                this.calculateTargets(child);
            }
            
            if (child.isIncluded()) {
                if (child.targets['onVisibleChildrenChange'] && !this.visibleChildrenLengthMap[child.oid]) {
                    this.visibleChildrenLengthMap[child.oid] = {
                        tmodel: child,
                        previous: undefined
                    };
                }
            }

            this.addToLocationList(child);

            this.applyFlowPosition(child);

            this.catchupNoDomLayoutTargets(child);

            if (!child.isDomIsland()) {
                child.calcAbsolutePosition(child.getX(), child.getY());
            }

            if (!child.excludeDefaultStyling()) {
                this.fixLocation(child);
            }
            
            const wasVisible = child.isVisible();

            this.calculateVisibility(child);

            if (container.visibilityDirty && child.hasChildren() && (wasVisible || child.isVisible())) {
                child.visibilityDirty = true;
            }            

            if (child.getDirtyLayout()?.count > 0) {
                this.locationListStats.push(`${child.oid}|${child.getDirtyLayout()?.count}|${child.getDirtyLayout()?.lastKey}`);
            } else {
                this.locationListStats.push(`${child.oid}|${child.getDirtyLayout()?.count ?? 0}`);
            }

            job.stage = 'resetDirtyLayout';
            
            this.visitedThisPass.add(child);

            if (child.hasChildren()) {
                if (child.shouldCalculateChildren()) {
                    stack.push({
                        container: child,
                        stage: 'init',
                        children: [],
                        viewport: undefined,
                        index: 0
                    });

                }
            }
        };

        while (stack.length) {
            if (ctx.calcEpoch !== this.calcEpoch) {
                return;
            }
            
            this.flushEarlyVisualTargets();

            if ((TUtil.now() - ctx.sliceStart) > ctx.budgetMs) {
                this.flushEarlyVisualTargets();

                await new Promise(requestAnimationFrame);

                if (ctx.calcEpoch !== this.calcEpoch) {
                    return;
                }

                ctx.sliceStart = TUtil.now();
                continue;
            }

            const job = stack[stack.length - 1];

            if (job.stage === 'init') {
                const container = job.container;

                job.layoutEpoch = container.layoutEpoch;

                const allChildrenList = this.calcChildren(container);
                if (container.childrenUpdateFlag) {
                    container.childrenUpdateFlag = false;
                    if (container.targets['onChildrenChange']) {
                        this.updatedContainerMap[container.oid] = container;
                    }
                }

                if (container.shouldBeBracketed()) {
                    container.backupDirtyLayout = {...container.dirtyLayout};
                }

                container.visibleChildren.length = 0;

                job.children = allChildrenList.slice(0);
                job.index = 0;
                job.viewport = container.createViewport();
                job.stage = 'child';
            }

            if (job.stage === 'resetDirtyLayout') {
                resetDirtyLayout(job);
            }

            if (job.stage === 'afterChild') {
                processAfterChild(job);
            }

            if (job.index >= job.children.length) {
                processAfterAllChildren(job);
                stack.pop();
                continue;
            }

            if (job.stage === 'child') {
                processChild(job);
            }
        }
    }

    processAfterStack() {
        for (const key in this.visibleChildrenLengthMap) {
            const entry = this.visibleChildrenLengthMap[key];
            const { tmodel, previous } = entry;
            if (!tmodel.isVisible()) {
                continue;
            }
            const current = tmodel.visibleChildren;
            // Scrolling one row often replaces a child without changing the count.
            if (!previous || previous.length !== current.length || current.some((row, i) => row !== previous[i])) {
                entry.previous = current.slice();
                this.runEventTargets(tmodel, ['onVisibleChildrenChange']);
            }
        }
        for (const key in this.updatedContainerMap) {
            const tmodel = this.updatedContainerMap[key];
            if (tmodel.isVisible()) {
                this.runEventTargets(tmodel, ['onChildrenChange']);
            }
            delete this.updatedContainerMap[key];
        }
    }

    calcChildren(container) {
        container.getChildren();

        if (container.shouldBeBracketed()) {
            return BracketGenerator.generate(container);
        } else {
            container.lastChildrenUpdate.additions.length = 0;
            container.lastChildrenUpdate.deletions.length = 0;
        }

        if (BracketGenerator.bracketMap[container.oid]) {
            BracketGenerator.release(container);
        }

        // A renderer can expose a flattened draw list through getChildren()
        // while participating in layout through a different logical tree.
        // Keep getChildren() for public APIs and use only its layout children.
        return container.getLayoutChildren?.() ?? container.getChildren();
    }

    calcNextLocation(child, container, viewport) {

        if (child.isLightweightChild) {
            this.calcNextLightweightLocation(child, container, viewport);
            return;
        }

        const previousX = child.x;
        const previousY = child.y;

        viewport.setLocation();

        let overflowed = false;

        if (viewport.isOverflow()) {
            overflowed = true;
            viewport.overflow();
            viewport.setLocation();
        }

        if (overflowed && (child.x !== previousX || child.y !== previousY)) {
            child.markLayoutDirty('overflow');
        }

        if (child.isIncluded()) {
            if (child.targets['onVisibleChildrenChange'] && !this.visibleChildrenLengthMap[child.oid]) {
                this.visibleChildrenLengthMap[child.oid] = {
                    tmodel: child,
                    previous: undefined
                };
            }
        }

        this.applyFlowPosition(child);

        this.catchupNoDomLayoutTargets(child);

        if (!child.isDomIsland()) {
            child.calcAbsolutePosition(child.getX(), child.getY());
        }

        if (!child.excludeDefaultStyling()) {
            child.addToStyleTargetList('x');
            child.addToStyleTargetList('y');
        }

        if (child.styleTargetMap?.size > 0 || child.updatingTargetList.length > 0) {
            this.addToLocationList(child);
        }

        this.calculateVisibility(child);

        const registered = getManager().visibleOidMap[child.oid];
        const shouldBeRegistered = child.isVisible() && child.isIncluded();

        if (shouldBeRegistered ? registered !== child : registered !== undefined) {
            this.addToLocationList(child);
        }

        if (child.isInFlow()) {
            if (TUtil.isNumber(child.val('appendNewLine'))) {
                viewport.appendNewLine();
            } else {
                viewport.nextLocation();
            }

            container.calcContentWidthHeight();
        }
    }

    // Flow can move a child without going through val(). Invalidate only
    // the children whose final coordinates changed after wrapping.
    applyFlowPosition(child) {
        const values = child.actualValues;
        const x = TModelUtil.isXDefined(child) ? values.x : child.x;
        const y = TModelUtil.isYDefined(child) ? values.y : child.y;
        if (values.x !== x || values.y !== y) {
            values.x = x;
            values.y = y;
            VisibilityUtil.geometryChanged(child);
        }
    }

    calcNextLightweightLocation(child, container, viewport) {
        viewport.setLocation();

        if (viewport.isOverflow()) {
            viewport.overflow();
            viewport.setLocation();
        }

        this.applyFlowPosition(child);

        this.catchupNoDomLayoutTargets(child);

        child.calcAbsolutePosition(child.getX(), child.getY());

        child.calcVisibility();

        const visible = child.isVisible();

        if (visible && child.isInFlow()) {
            container.visibleChildren.push(child);
        }

        if (child.isInFlow()) {
            if (TUtil.isNumber(child.val("appendNewLine"))) {
                viewport.appendNewLine();
            } else {
                viewport.nextLocation();
            }

            container.calcContentWidthHeight();
        }
    }

    calculateVisibility(tmodel) {
        const previous = tmodel.visibilityStatus;
        const previousVisible = previous?.isVisible;
        const wasVisible = previousVisible ?? tmodel.isVisible();

        tmodel.calcVisibility();

        // A percentage (including calc) can resolve to a new pixel size
        // without the target string changing. Reuse the measured dimensions.
        const current = tmodel.visibilityStatus;
        if (previous && current && previous !== current) {
            const { width, height } = tmodel.actualValues;
            const changedWidth = previous.width !== current.width && typeof width === 'string' && width.includes('%');
            const changedHeight = previous.height !== current.height && typeof height === 'string' && height.includes('%');
            if (changedWidth || changedHeight) {
                const now = TUtil.now();
                if (changedWidth) { tmodel.domWidthTimestamp = now; }
                if (changedHeight) { tmodel.domHeightTimestamp = now; }
                VisibilityUtil.geometryChanged(tmodel);
                if (tmodel.hasChildren()) {
                    tmodel.visibilityDirty = true;
                }
            }
        }

        const nowVisible = tmodel.isVisible();

        tmodel.visibilityStatus ||= {};
        tmodel.visibilityStatus.lastIsVisible = previousVisible;
        tmodel.visibilityStatus.isVisible = nowVisible;

        tmodel.isNowVisible = !wasVisible && nowVisible;
        tmodel.isNowInvisible = (wasVisible || wasVisible === undefined) && !nowVisible;

        if (tmodel.isNowVisible || tmodel.isNowInvisible) {
            tmodel.markLayoutDirty('isNowVisible');
            this.addToLocationList(tmodel);
            tmodel.onVisibilityChange?.(nowVisible);
        }

        if (tmodel.isNowVisible && tmodel.hasChildren()) {
            tmodel.visibilityDirty = true;
        }

        ScheduleUtil.pauseResumeSchedule(tmodel);

        if (tmodel.type !== 'BI' && nowVisible && tmodel.isInFlow() && tmodel.getParent() &&
                (tmodel.visibilityStatus.selfVisible !== false || tmodel.getVisibilityState() === 1)) {
            tmodel.getParent().visibleChildren.push(tmodel);
        }
    }

    calculateTargets(tmodel) {
        if (tmodel.hasDomNow) {
            this.retryDomTargets(tmodel);
        }
        
        this.checkInternalEvents(tmodel);

        ScheduleUtil.pauseResumeSchedule(tmodel);

        getTargetManager().applyTargetValues(tmodel);
        if (tmodel.updatingTargetList.length > 0) {
            getTargetManager().setActualValues(tmodel, tmodel.updatingTargetList);
        }

        if (TModelUtil.shouldMeasureWidthFromDom(tmodel)) {
            if (tmodel.hasDom()) {
                TModelUtil.setWidthFromDom(tmodel);
            } else {
                tmodel.markLayoutDirty('width');
            }
        }

        if (TModelUtil.shouldMeasureHeightFromDom(tmodel)) {
            if (tmodel.hasDom()) {
                TModelUtil.setHeightFromDom(tmodel);
            } else {
                tmodel.markLayoutDirty('height');
            }
        }

        if (tmodel.isNowVisible || tmodel.hasDomNow) {
            this.retryPendingTargets(tmodel);
        }

        tmodel.isNowVisible = false;
        tmodel.hasDomNow = false;
        tmodel.targetExecutionCount++;
    }
    
    retryPendingTargets(tmodel) {
        const pending = tmodel.pendingTargets;

        if (!pending?.size) {
            return;
        }

        for (const key of [...pending]) {
            
            if (!tmodel.pendingTargets?.has(key)) {
                continue;
            }

            TargetUtil.cleanupTarget(tmodel, key);
            TargetUtil.shouldActivateNextTarget(tmodel, key);
        }
    }

    catchupNoDomLayoutTargets(tmodel) {
        if (!tmodel.noDomUpdatingTargets?.size) {
            return;
        }

        if (tmodel.isLightweightChild) {
            tmodel.catchupNoDomLayoutTargets();
            return;
        }

        const manager = getTargetManager();

        for (const key of [...tmodel.noDomUpdatingTargets]) {
            if (ScheduleUtil.shouldPauseTarget(tmodel, key)) {
                continue;
            }

            const result = manager.catchupTargetByElapsed(tmodel, key);

            if (!result.done) {
                continue;
            }

            tmodel.noDomUpdatingTargets.delete(key);

            if (!tmodel.noDomUpdatingTargets.size) {
                tmodel.noDomUpdatingTargets = undefined;
            }

            manager.fireOnEnd(tmodel, key);
        }
    }
    
    processPriorityEvents() {
        const events = getEvents();
        const priority = events.priorityEventTModels;

        if (!priority?.size) {
            return false;
        }

        const epoch = events.capturedEventEpoch;
        let processed = false;
        let hasNonBatchableEvent = false;

        for (const tmodel of priority) {
            if (!tmodel.externalEventMap?.size) {
                continue;
            }

            const result = this.checkExternalEvents(tmodel);

            processed ||= result !== null;
            hasNonBatchableEvent ||= result === true;

            tmodel.priorityProcessedEventEpoch = epoch;

            if (tmodel.hasEventDirty()) {
                tmodel.processedEventEpoch = tmodel.eventDirtyEpoch;
            }
        }

        priority.clear();

        return processed && !hasNonBatchableEvent;
    }

    checkExternalEvents(tmodel) {
        const externalEventMap = tmodel.externalEventMap;
        
        if (externalEventMap?.size > 0) {
            const eventTargets = [];
            const eventMap = TargetData.allEventMap;

            for (const [targetName] of externalEventMap) {
                if (eventMap[targetName](tmodel)) {
                    eventTargets.push(tmodel.allTargetMap[targetName]);
                }
            }
            
            if (!eventTargets.length) {
                return null;
            }

            this.runEventTargets(tmodel, eventTargets);

            return eventTargets.some(key => tmodel.targets[key]?.eventBatchable === false);
        }

        return false;
    }

    checkInternalEvents(tmodel) {
        const eventTargets = [];
        const eventMap = TargetData.internalEventMap;

        const internalEventMap = tmodel.internalEventMap;
        if (internalEventMap?.size > 0) {
            for (const [targetName] of internalEventMap) {
                if (eventMap[targetName](tmodel)) {
                    eventTargets.push(tmodel.allTargetMap[targetName]);
                }
            }
        }

        this.runEventTargets(tmodel, eventTargets);
    }

    runEventTargets(tmodel, eventTargets) {

        eventTargets.forEach(targetName => {
            if (tmodel.isTargetEnabled(targetName) && !tmodel.isTargetUpdating(targetName)) {
                if (tmodel.targetValues[targetName]) {
                    tmodel.targetValues[targetName].status = '';
                }
                
                TargetExecutor.executeDeclarativeTarget(tmodel, targetName, { prepare: true });
                
                const result = tmodel.val(targetName);

                if (Array.isArray(result)) {
                    result.forEach(t => TargetUtil.activateSingleTarget(tmodel, t));
                } else if (typeof result === 'string') {
                    TargetUtil.activateSingleTarget(tmodel, result);
                }
                
                if ((Array.isArray(result) && result.length) || (typeof result === 'string' && result.length)) {
                    tmodel.targets[targetName].eventBatchable = false;
                }

                TargetUtil.shouldActivateNextTarget(tmodel, targetName);
            }
        });
    }
    
    retryDomTargets(tmodel) {
        const onDomReady = tmodel.targets.onDomReady;
        const source = onDomReady?.value ?? onDomReady;
        const value = typeof source === "function" ? source.call(tmodel) : source;

        if (!value) {
            return;
        }

        const targets = Array.isArray(value) ? value : [value];

        targets.forEach(targetName => {
            if (targetName.endsWith("$")) {
                return;
            }

            if (tmodel.targets[targetName]?.active === false) {
                return;
            }

            // Reattaching a host keeps its existing fragments. Only the first
            // attachment should auto-start a DOM-dependent child factory.
            if (TargetData.requiresDom(targetName) && tmodel.isExecuted(targetName)) {
                return;
            }

            TargetUtil.activateSingleTarget(tmodel, targetName);
        });
    }

    addToLocationList(tmodel) {
        if (!this.hasLocationMap[tmodel.oid]) {
            this.hasLocationList.push(tmodel);
            this.hasLocationMap[tmodel.oid] = tmodel;
        }
    }

    fixLocation(tmodel) {
        // Batch layout and target writes together before updating a native effect.
        tmodel.addToStyleTargetList('x');
        tmodel.addToStyleTargetList('y');
    }
    
    queueEarlyVisualTarget(tmodel, key) {
        if (!this.calcBusy || !this.visitedThisPass.has(tmodel) || !tmodel.hasDom() || !tmodel.isVisible()) {
            return;
        }

        // Start with opacity only. Other properties may affect layout.
        if (TargetUtil.getTargetName(key) !== 'opacity') {
            return;
        }

        let keys = this.earlyVisualTargets.get(tmodel);

        if (!keys) {
            keys = new Set();
            this.earlyVisualTargets.set(tmodel, keys);
        }

        keys.add(key);
    }

    flushEarlyVisualTargets() {
        if (!this.earlyVisualTargets.size) {
            return;
        }

        const pending = this.earlyVisualTargets;
        this.earlyVisualTargets = new Map();

        for (const [tmodel, keys] of pending) {
            if (!tmodel.exists() || !tmodel.hasDom() || !tmodel.isVisible()) {
                continue;
            }

            const updatingKeys = [...keys].filter(key => tmodel.targetValues[key]?.status === 'updating');

            if (!updatingKeys.length) {
                continue;
            }

            const manualKeys = updatingKeys.filter(key => !tmodel.canBeAnimated(key));

            getTargetManager().setActualValues(tmodel, updatingKeys);

            if (manualKeys.length) {
                TModelUtil.fixStyle(tmodel, { keys: manualKeys });
            }

            this.addToLocationList(tmodel);
        }
    }

}

export { LocationManager };