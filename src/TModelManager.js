import { BracketGenerator } from "./BracketGenerator.js";
import { $Dom } from "./$Dom.js";
import { TUtil } from "./TUtil.js";
import { SearchUtil } from "./SearchUtil.js";
import { App, getLoader, getLocationManager, getEvents, getTargetManager, tRoot, getRunScheduler } from "./App.js";
import { TModelUtil } from "./TModelUtil.js";
import { TargetUtil } from "./TargetUtil.js";
import { AnimationUtil } from "./AnimationUtil.js";
import { TargetData } from "./TargetData.js";

/**
 * It analyzes all objects and based on their needs, creates or removes DOM elements, restyles objects, and rerenders them. 
 * It plays a crucial role in the TargetJ process cycle.
 */
class TModelManager {
    constructor() {
        this.init();
    }

    init() {
        this.lists = {
            visible: [],
            rerender: [],
            restyle: [],
            reasyncStyle: [],
            reattach: [],
            relocation: [],
            deletedDom: [],
            noDom: [],
            updatingTModels: [],
            activeTModels: [],
            noDomVisibilityTModels: [],
            updatingTargets: [],
            activeTargets: []
        };
        this.visibleOidMap = {};
        this.preservedDomMap = {};
        this.targetMethodMap = {};
        // Opt-in, bounded event history for the documentation execution overlay.
        // Unlike targetMethodMap, this is not cleared by each analysis pass.
        this.trackTargetExecution = false;
        this.targetExecutionRoot = null;
        this.targetExecutionEvents = new Map();
        this.observedExecutionWrites = null;
        this.onTargetExecutionPending = null;
        this.noDomMap = {};
        this.domPolicyMap = new Map();
        this.deletedTModelRoots = new Set();
    }

    clearFrameLists() {
        this.lists.visible.length = 0;
        this.lists.rerender.length = 0;
        this.lists.restyle.length = 0;
        this.lists.reasyncStyle.length = 0;
        this.lists.reattach.length = 0;
        this.lists.relocation.length = 0;        
        this.lists.noDom.length = 0;
        this.lists.updatingTModels.length = 0;
        this.lists.activeTModels.length = 0;
        this.lists.noDomVisibilityTModels.length = 0;
        this.lists.updatingTargets.length = 0;
        this.lists.activeTargets.length = 0;
        this.targetMethodMap = {};
        this.noDomMap = {};
    }
    
    drainTargetExecutionEvents() {
        const result = [...this.targetExecutionEvents.values()];
        this.targetExecutionEvents.clear();
        return result;
    }

    recordTargetExecution(model, targetName, methodNames, particleSource) {
        // All instances of a compiled declaration share one source object.
        // Its live count can change without replacing the queued event.
        if (!this.trackTargetExecution || (particleSource && this.targetExecutionEvents.has(particleSource))) {
            return;
        }

        // The viewer polls writes it has already seen. A new setTarget call
        // increments the epoch, even if it reuses the same target value object.
        if (!particleSource && this.observedExecutionWrites &&
                (methodNames === 'value' || (methodNames?.length === 1 && methodNames[0] === 'value'))) {
            const write = model.targetValues?.[targetName];
            if (write?.isImperative && write.epoch !== undefined &&
                    this.observedExecutionWrites.get(write) === write.epoch) {
                return;
            }
        }
        if (!this.isTrackedExampleModel(model)) { return; }
        const id = particleSource ?? `${model.oid}\0${targetName}`;
        const wasEmpty = this.targetExecutionEvents.size === 0;
        const old = this.targetExecutionEvents.get(id);
        const names = Array.isArray(methodNames) ? methodNames : [methodNames];
        const event = old?.model === model ? old : { model, targetName, methodNames: [] };
        for (const name of names) {
            if (!event.methodNames.includes(name)) { event.methodNames.push(name); }
        }
        if (old) { this.targetExecutionEvents.delete(id); }
        if (particleSource) { event.particleSource = particleSource; }
        this.targetExecutionEvents.set(id, event);
        if (this.targetExecutionEvents.size > 256) {
            this.targetExecutionEvents.delete(this.targetExecutionEvents.keys().next().value);
        }
        // Notify once per batch, even when the triggering target requests no further runs.
        if (wasEmpty && this.targetExecutionRoot) {
            this.onTargetExecutionPending?.();
        }
    }

    isTrackedExampleModel(model) {
        const root = this.targetExecutionRoot;
        if (!root) {
            return true;
        }
        for (let node = model; node; node = node.getRealParent?.() ?? node.parent) {
            if (node === root) {
                return true;
            }
        }
        return false;
    }

    clearAll() {
        this.visibleOidMap = {};
        this.preservedDomMap = {};
        this.targetExecutionEvents.clear();
        this.observedExecutionWrites = null;
        this.targetExecutionRoot = null;
        this.onTargetExecutionPending = null;
        this.trackTargetExecution = false;
        this.clearFrameLists();
        this.deleteDoms();   
        this.domPolicyMap.clear();  
    }

    analyze() {
        const lastVisibleMap = { ...this.visibleOidMap };
        const lastPreservedMap = { ...this.preservedDomMap };

        this.clearFrameLists();
        this.collectDeletedTModels();

        const activated = [];

        for (const tmodel of getLocationManager().hasLocationList) {
            if (tmodel.isLightweightChild) {
                delete lastVisibleMap[tmodel.oid];
                delete lastPreservedMap[tmodel.oid];
                delete this.visibleOidMap[tmodel.oid];
                delete this.preservedDomMap[tmodel.oid];
                this.domPolicyMap.delete(tmodel.oid);

                continue;
            }

            lastVisibleMap[tmodel.oid] = undefined;
            lastPreservedMap[tmodel.oid] = undefined;
            
            if (!tmodel.exists()) {
                if (tmodel.hasDom()) {
                    this.addToDeletedDom(tmodel);
                }
                delete this.visibleOidMap[tmodel.oid];
                delete this.preservedDomMap[tmodel.oid];

                continue;
            }            

            const visible = tmodel.isVisible();
            
            if (!visible && tmodel.noDomUpdatingTargets?.size && [...tmodel.noDomUpdatingTargets].some(key => {
                const targetValue = tmodel.targetValues[key];

                return (TargetData.affectsVisibility(key) && targetValue?.catchupAt !== undefined);
            })) {
                this.lists.noDomVisibilityTModels.push(tmodel);
            }

            if (visible && tmodel.isIncluded()) {
                this.visibleOidMap[tmodel.oid] = tmodel;
                delete this.preservedDomMap[tmodel.oid];
                this.lists.visible.push(tmodel);                 
            } else {
                delete this.visibleOidMap[tmodel.oid];
            }
            
            const preserveDom = this.shouldPreserveDom(tmodel);
            
            if (!visible && preserveDom && tmodel.hasDom()) {
                this.preservedDomMap[tmodel.oid] = tmodel;
            } else {
                delete this.preservedDomMap[tmodel.oid];
            }
            
            if (tmodel.hasDom()) {
                if (!tmodel.canHaveDom() || !tmodel.isIncluded() || (!visible && !preserveDom)) {
                    this.addToDeletedDom(tmodel);

                    tmodel.getChildren().forEach(child => {
                        if (child.isLightweightChild) {
                            return;
                        }

                        if (!child.managesOwnScroll()) {
                            this.addToRecursiveDeletedDom(child);
                        }
                    });
                }
            }
            
            if (visible) {

                const state = tmodel.state();

                if (state.updatingTargetList?.length > 0 || tmodel.hasAnimatingTargets()) {
                    this.lists.updatingTModels.push(tmodel);
                    this.lists.updatingTargets = [...this.lists.updatingTargets, ...state.updatingTargetList];
                }
                
                if (state.activeTargetList?.length > 0) {
                    this.lists.activeTModels.push(tmodel);
                    this.lists.activeTargets = [...this.lists.activeTargets, ...state.activeTargetList];
                }
                              
            }
            
            if (preserveDom && !visible && tmodel.hasDom()) {
                if (this.getDomPolicy(tmodel) === 'required') {
                    if (tmodel.needsReattach()) {
                        this.lists.reattach.push(tmodel);
                    }

                    if (this.needsReasyncStyle(tmodel)) {
                        this.lists.reasyncStyle.push(tmodel);
                    }
                }

                if (this.needsRestyle(tmodel)) {
                    this.lists.restyle.push(tmodel);
                }
            }
            
            if (visible) {
                if (this.needsRerender(tmodel)) {
                    this.lists.rerender.push(tmodel);            
                }
                if (this.needsRestyle(tmodel)) {
                    this.lists.restyle.push(tmodel);               
                }
                if (this.needsReasyncStyle(tmodel)) {
                    this.lists.reasyncStyle.push(tmodel);
                }
                if (tmodel.needsReattach()) {
                    this.lists.reattach.push(tmodel);            
                }
                if (this.needsRelocation(tmodel)) {
                    this.lists.relocation.push(tmodel);            
                }
                
                const state = tmodel.state();

                if (state.targetMethodMap && Object.keys(state.targetMethodMap).length > 0) {
                    this.targetMethodMap[tmodel.oid] = { ...state.targetMethodMap };
                    state.targetMethodMap = {};
                }                  
            }

            if (this.shouldCreateDom(tmodel, visible) && !this.noDomMap[tmodel.oid]) {
                if (tmodel.getDomHolder()?.exists() || this.noDomMap[tmodel.getDomParent()?.oid]) {
                    this.lists.noDom.push(tmodel);
                    this.noDomMap[tmodel.oid] = true;
                } else {
                    tmodel.markLayoutDirty('noDomHolder');
                }
            }
        }
        
        activated.forEach(t => t.deactivate());
                
        Object.values({ ...lastVisibleMap, ...lastPreservedMap }).filter(Boolean).forEach(tmodel => {
            const exists = tmodel.exists();
            const included = exists && tmodel.isIncluded();

            if (!exists || !included) {
                if (tmodel.hasDom()) {
                    this.addToDeletedDom(tmodel);
                } else {
                    delete this.visibleOidMap[tmodel.oid];
                    delete this.preservedDomMap[tmodel.oid];
                    this.domPolicyMap.delete(tmodel.oid);
                }
            } else if (!tmodel.hasDom() && tmodel.canHaveDom()) {
                delete this.visibleOidMap[tmodel.oid];
                delete this.preservedDomMap[tmodel.oid];
                tmodel.visibilityStatus = undefined;

                tmodel.markLayoutDirty("noDom");
            }

        });
                 
        return this.lists.noDom.length > 0 ? 0 :
               this.lists.reattach.length > 0 ? 1 :
               this.lists.relocation.length > 0 ? 2 :
               this.lists.rerender.length > 0 ? 3 :
               this.lists.reasyncStyle.length > 0 ? 4 :
               this.lists.deletedDom.length > 0 ? 5 :
               this.lists.restyle.length > 0 ? 10 : -1;
    }
    
    shouldPreserveDom(tmodel) {
        if (!tmodel.isIncluded()) {
            return false;
        }

        if (tmodel.reuseDomDefinition()) {
            return true;
        }

        const policy = this.getDomPolicy(tmodel);

        return policy === "keep" || policy === "required";
    }
    
    shouldHaveDom(tmodel, visible = tmodel.isVisible()) {
        if (tmodel.isLightweightChild || !tmodel.canHaveDom() || !tmodel.isIncluded()) {
            return false;
        }

        return visible || tmodel.reuseDomDefinition() || this.getDomPolicy(tmodel) === "required";
    }

    shouldCreateDom(tmodel, visible = tmodel.isVisible()) {
        return !tmodel.hasDom() &&
            this.shouldHaveDom(tmodel, visible);
    }

    getDomPolicy(tmodel) {
        if (this.domPolicyMap.has(tmodel.oid)) {
            return this.domPolicyMap.get(tmodel.oid);
        }

        let current = tmodel;

        while (current && current !== tRoot()) {
            const policy = current.val("dom");

            if (TUtil.isDefined(policy)) {
                this.domPolicyMap.set(tmodel.oid, policy);
                return policy;
            }

            current = current.parent;
        }

        this.domPolicyMap.set(tmodel.oid, "auto");
        return "auto";
    }

    isBracketVisible(tmodel) {
        tmodel = tmodel.bracket;
        
        while(tmodel) {
            if (tmodel.type !== 'BI') {
                break;
            }
            if (!tmodel.isVisible()) {
                return false;
            }
            
            tmodel = tmodel.getParent();
        }
        
        return true;
    }
    
    addToRecursiveDeletedDom(tmodel) {
        if (tmodel.isLightweightChild) {
            return;
        }

        delete this.visibleOidMap[tmodel.oid];
        delete this.preservedDomMap[tmodel.oid];

        if (!this.lists.deletedDom.includes(tmodel)) {
            if (tmodel.hasDom()) {
                this.lists.deletedDom.push(tmodel);
            }

            tmodel.getChildren().forEach(child => {
                if (!child.isLightweightChild && !child.managesOwnScroll()) {
                    this.addToRecursiveDeletedDom(child);
                }
            });
        }
    }
    
    addToDeletedDom(tmodel) {
        delete this.visibleOidMap[tmodel.oid];
        delete this.preservedDomMap[tmodel.oid];

        if (!this.lists.deletedDom.includes(tmodel)) {
            this.lists.deletedDom.push(tmodel);
        }
    }
    
    markTModelDeleted(tmodel) {
        if (tmodel) {
            this.deletedTModelRoots.add(tmodel);
        }
    }
    
    collectDeletedTModels() {
        if (!this.deletedTModelRoots.size) {
            return;
        }
        const members = new Set();
        const parents = new Set();
        for (const root of this.deletedTModelRoots) {
            // A move can reattach a model in the same pass.
            if (!root.exists()) {
                this.addDeletedTree(root, members);
                if (root.parent) { parents.add(root.parent); }
            }
        }
        this.deletedTModelRoots.clear();
        if (!members.size) { return; }

        // Batch the registry scans, including large removeChildren() calls.
        const ids = new Set();
        for (const model of members) { ids.add(model.oid); }
        getEvents().detachScope({ members, ids });
        getLoader().detachScope({ members, ids });
        SearchUtil.clear();
        for (const [key, event] of this.targetExecutionEvents) {
            if (members.has(event.model)) { this.targetExecutionEvents.delete(key); }
        }
        for (const parent of parents) {
            TargetUtil.releaseChildReferences(parent, child => members.has(child));
            // A removed child can no longer notify its waiting parent.
            if (parent.pendingTargets?.size && !members.has(parent) && parent.exists()) {
                getLocationManager().retryPendingTargets(parent);
            }
        }
    }

    addDeletedTree(tmodel, members) {
        if (tmodel.isLightweightChild || members.has(tmodel)) {
            return;
        }

        members.add(tmodel);
        if (tmodel.hasAnimatingTargets()) {
            tmodel.cancelAnimation({ mode: "hold", commitStyle: false });
        }
        tmodel.gpuSurfaceOwner?.unregisterTModelSurface(tmodel);
        tmodel.disposeRuntimeDerivedState?.();

        delete this.visibleOidMap[tmodel.oid];
        delete this.preservedDomMap[tmodel.oid];
        this.domPolicyMap.delete(tmodel.oid);
        
        if (App.tmodelIdMap[tmodel.oid] === tmodel) {
            delete App.tmodelIdMap[tmodel.oid];
        }
        
        for (const child of tmodel.childHandles ?? []) {
            members.add(child);
            if (App.tmodelIdMap[child.oid] === child) {
                delete App.tmodelIdMap[child.oid];
            }
        }

        const location = getLocationManager();
        location.domIslandSet.delete(tmodel);
        location.earlyVisualTargets.delete(tmodel);
        if (location.visibleChildrenLengthMap[tmodel.oid]?.tmodel === tmodel) {
            delete location.visibleChildrenLengthMap[tmodel.oid];
        }
        if (BracketGenerator.pageMap[tmodel.oid] === tmodel.allChildrenList) {
            BracketGenerator.release(tmodel);
        }

        if (tmodel.$dom && !this.lists.deletedDom.includes(tmodel)) {
            this.lists.deletedDom.push(tmodel);
        }

        for (const child of tmodel.getChildren()) {
            if (!child.isLightweightChild) {
                this.addDeletedTree(child, members);
            }
        }
    }

    getVisibles() {
        return Object.values(this.visibleOidMap);
    }
    
    getAvailableDoms() {
        return Object.values({
            ...this.preservedDomMap,
            ...this.visibleOidMap
        });
    }
    
    needsRelocation(tmodel) {
        if (tmodel.hasDom() && TUtil.isDefined(tmodel.domOrderIndex)) {            
            return true;
        }
        
        return false;
    }

    needsRerender(tmodel) {
        const html = tmodel.getHtml();

        if (!tmodel.hasDom() || !TUtil.isDefined(html)) {
            return false;
        }

        return tmodel.$dom.innerHTML() !== String(html) || tmodel.$dom.textOnly !== tmodel.isTextOnly();
    }

    needsRestyle(tmodel) {
        return tmodel.hasDom() && tmodel.styleTargetMap?.size > 0;
    }
    
    needsReasyncStyle(tmodel) {
        return tmodel.hasDom() && tmodel.asyncStyleTargetMap?.size > 0;
    }
    
    renderTModels() {
        for (const tmodel of this.lists.rerender) {
            tmodel.isTextOnly() ? tmodel.$dom?.text(tmodel.getHtml()) : tmodel.$dom?.html(tmodel.getHtml());
            tmodel.setLastUpdate('html');
            tmodel.domHeightTimestamp = 0;
            tmodel.domWidthTimestamp = 0; 
        } 
    }
    
    reattachTModels() {
        const reattached = [];
        for (const tmodel of this.lists.reattach) { 
            const changed = tmodel.hasBaseElementChanged();
            
            const domParent = tmodel.getDomParent();
            if (!domParent || !domParent.$dom) {
                continue;
            }
               
            domParent.$dom.removeElement(tmodel.$dom.element);          
            
            if (changed) {
                TModelUtil.createDom(tmodel);
                TModelUtil.patchDom(tmodel);
                TModelUtil.initStyleMaps(tmodel);
                if (this.needsRestyle(tmodel)) {
                    this.lists.restyle.push(tmodel);
                }
                if (this.needsReasyncStyle(tmodel)) {
                    this.lists.reasyncStyle.push(tmodel);
                }  
                
                reattached.push(tmodel);
            }
    
            if (tmodel.getDomHolder()) {  
                tmodel.getDomHolder().appendTModel$Dom(tmodel);
            }
        }
        
        this.activatePendingTargetsAfterDom(reattached);
    }
    
    relocateTModels() {
        this.lists.relocation.sort((a, b) => b.domOrderIndex - a.domOrderIndex);
        
        for (const tmodel of this.lists.relocation) { 
            const domParent = tmodel.getDomParent();
            if (!domParent || !domParent.$dom) {
                continue;
            }            
            
            domParent.$dom.relocate(tmodel, tmodel.domOrderIndex);
            tmodel.domOrderIndex = undefined;
        }
    }
    
    resetTModelDom(tmodel) { 
        tmodel.styleMap = {};
        tmodel.tfMap = {};
        tmodel.hasDomNow = false;
        tmodel.$dom = null;       
    };
    
    deleteDoms() {
        for (const tmodel of this.lists.deletedDom) {
            if (tmodel.val('sourceDom')) {
                continue;
            }
                
            this.deleteDom(tmodel);
        }
        
        this.lists.deletedDom.length = 0;
    }
    
    deleteDom(tmodel) {
        const element = tmodel.$dom?.element;
        const canvas = tmodel.particleRenderer?.canvasLayer;

        if (tmodel.hasAnimatingTargets()) {
            AnimationUtil.detachAnimationsOnDeleteDom(tmodel);
        }

        canvas?.remove();
        element?.remove();
        
        tmodel.hadDom = true;
        
        this.resetTModelDom(tmodel);
    }
    
    fixStyles() {
        for (const tmodel of this.lists.restyle) {
            if (tmodel.hasDom()) {
                TModelUtil.fixStyle(tmodel);
                this.retryTargetsAfterStyle(tmodel);
            }
        }       
    }
    
    fixAsyncStyles() {
        for (const tmodel of this.lists.reasyncStyle) {
            if (tmodel.hasDom()) {
                TModelUtil.fixAsyncStyle(tmodel);
                this.retryTargetsAfterStyle(tmodel);
            }
        }
    }

    retryTargetsAfterStyle(tmodel) {
        if (TargetUtil.hasPendingStyles(tmodel)) {
            return;
        }

        for (const key of [...(tmodel.pendingTargets ?? [])]) {
            TargetUtil.shouldActivateNextTarget(tmodel, key);
        }

        for (const [key, targetValue] of Object.entries(tmodel.targetValues)) {
            if (targetValue.isImperative && targetValue.status === 'complete') {
                const { originalTModel, originalTargetName } = targetValue;

                if (originalTModel?.isTargetDone(originalTargetName)) {
                    TargetUtil.cleanupTarget(originalTModel, originalTargetName);
                }
            } else if (targetValue.status === 'done' && !targetValue.onCompleteFired) {
                TargetUtil.cleanupTarget(tmodel, key);
            }
        }
    }

    activatePendingTargetsAfterDom(tmodels, { restoredDoneTargets = true } = {}) {
        for (const tmodel of tmodels) {
            if (!tmodel.hasDom()) {
                tmodel.markLayoutDirty('noDom');
                continue;
            }

            if (tmodel.noDomUpdatingTargets) {
                for (const target of [...tmodel.noDomUpdatingTargets]) {
                    tmodel.addTargetToStatusList(target);
                }

                tmodel.noDomUpdatingTargets = undefined;
            }

            const pending = tmodel.pendingTargets;
            const visited = new Set();
            
            if (pending) {            
                for (const key of [...pending]) {
                    visited.add(key);
                    TargetUtil.cleanupTarget(tmodel, key);
                    TargetUtil.shouldActivateNextTarget(tmodel, key);
                }
            }
            
            if (restoredDoneTargets) {
                for (const key of Object.keys(tmodel.targetValues)) {
                    const targetValue = tmodel.targetValues[key];

                    if (targetValue.status !== 'done' || visited.has(key)) {
                        continue;
                    }
                    
                   if (tmodel.isTargetInLoop(key) || tmodel.isTargetPassiveLoop(key)) {
                        continue;
                    }
                    
                    TargetUtil.cleanupTarget(tmodel, key);
                    TargetUtil.shouldActivateNextTarget(tmodel, key);
                }
            }
        }
    }
    
    catchupNoDomTargetsBeforeStyle(tmodel) {
        if (!tmodel.noDomUpdatingTargets?.size) {
            return;
        }

        for (const key of [...tmodel.noDomUpdatingTargets]) {
            const targetValue = TargetUtil.getOwnTarget(tmodel.targetValues, key);

            if (!targetValue) {
                continue;
            }

            getTargetManager().catchupTargetByElapsed(tmodel, key, {
                fireEnd: false
            });

            delete targetValue.catchupAt;
            
            const newStatus = getTargetManager().calculateTargetStatus(tmodel, key);
            tmodel.setTargetStatus(key, newStatus);
        }

        tmodel.noDomUpdatingTargets = undefined;
        
    }
    
    createDoms() {
        if (this.lists.noDom.length === 0) {
            return;
        }
        
        const holdersMap = new Map();
        const preStyled = new Set();
        const styleBatch = [];
        const needsDom = [];
        const attached = [];

        this.lists.noDom.sort((a, b) => a.getUIDepth() - b.getUIDepth());

        for (const tmodel of this.lists.noDom) {
            const domId = tmodel.domId ?? tmodel.oid;

            if ($Dom.query(`#${domId}`)) {
                tmodel.$dom = new $Dom(`#${domId}`);
                tmodel.$dom.attr('tgjs', 'true');
                tmodel.hasDomNow = true;
                tmodel.markLayoutDirty('hasDomNow');
                attached.push(tmodel);

                if (this.needsRerender(tmodel)) {
                    this.lists.rerender.push(tmodel);
                }
                if (this.needsRestyle(tmodel)) {
                    this.lists.restyle.push(tmodel);
                }
                if (this.needsReasyncStyle(tmodel)) {
                    this.lists.reasyncStyle.push(tmodel);
                }
            } else {
                needsDom.push(tmodel);
            }
        }

        for (const tmodel of needsDom) {
            const domHolder = tmodel.getDomHolder();

            if (!domHolder) {
                tmodel.markLayoutDirty('noDomHolder');
                continue;
            }

            tmodel.$dom = undefined;
            if (tmodel.val('$dom')) {
                tmodel.$dom = tmodel.val('$dom');
                if (!tmodel.hasDom()) {
                    domHolder.appendTModel$Dom(tmodel);
                }

                attached.push(tmodel);
                continue;
            }

            TModelUtil.createDom(tmodel);
            TModelUtil.patchDom(tmodel);

            TModelUtil.initStyleMaps(tmodel);
            TModelUtil.fixStyle(tmodel);
            TModelUtil.fixAsyncStyle(tmodel);

            preStyled.add(tmodel);
            styleBatch.push(tmodel);
            attached.push(tmodel);

            let entry = holdersMap.get(domHolder);
            if (!entry) {
                entry = {domHolder, fragment: $Dom.createDocumentFragment(), tmodels: []};
                holdersMap.set(domHolder, entry);
            }

            entry.fragment.appendChild(tmodel.$dom.element);
            entry.tmodels.push(tmodel);
        }

        for (const { domHolder, fragment } of holdersMap.values()) {
            domHolder.appendElement(fragment);
        }

        for (const tmodel of attached) {
            this.catchupNoDomTargetsBeforeStyle(tmodel);
        }

        const domReady = [];

        for (const tmodel of styleBatch) {
            if (tmodel.hasDom()) {
                tmodel.hasDomNow = true;
                tmodel.markLayoutDirty('hasDomNow');
                domReady.push(tmodel);
            }
        }

        for (const tmodel of attached) {
            if (!tmodel.hasDom()) {
                continue;
            }

            if (!preStyled.has(tmodel)) {
                TModelUtil.initStyleMaps(tmodel);
            }
            
            TModelUtil.fixStyle(tmodel);
            TModelUtil.fixAsyncStyle(tmodel);

            // Layout can finish before the scroller has a DOM. Publish its
            // full range now, before a scroll can be clamped to mounted rows.
            if (!tmodel.gpuChildrenEnabled && tmodel.allChildrenList.length) {
                TModelUtil.syncScrollExtent(tmodel);
            }
        }
        
        for (const tmodel of domReady) {
            tmodel.onDomAvailable();
        }

        this.activatePendingTargetsAfterDom(attached);

        getEvents().attachEvents(attached);
        
        if (domReady.length) {
            getRunScheduler().schedule(1, 'createDoms');
        }
    }
}

export { TModelManager };