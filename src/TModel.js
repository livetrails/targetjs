import { BaseModel } from "./BaseModel.js";
import { App, getLocationManager, getRunScheduler, getEvents, getManager, getScreenWidth, getScreenHeight } from "./App.js";
import { Viewport } from "./Viewport.js";
import { TUtil } from "./TUtil.js";
import { VisibilityUtil } from "./VisibilityUtil.js";
import { TargetData } from "./TargetData.js";
import { SearchUtil } from "./SearchUtil.js";
import { TargetUtil } from "./TargetUtil.js";
import { TModelUtil } from "./TModelUtil.js";
import { DomInit } from "./DomInit.js";
import { StateUtil } from "./StateUtil.js";
import { TModelFactory } from "./TModelFactory.js";
import { ParticleExplode } from "./ParticleExplode.js";
import { HtmlToCanvas } from "./HtmlToCanvas.js";


/**
 * It provides the base class for all objects in an app where targets are defined. 
 * These objects typically have a DOM but can also operate without one.
 */
class TModel extends BaseModel {
    static visibilityEpoch = 1;
    constructor(type, targets, oid, options = {}) {
        super(type, targets, oid, options);
        
        this.allChildrenList = [];
        this.allChildrenMap = {};
        this.childrenUpdateFlag = false;

        this.$dom = null;

        this.x = 0;
        this.y = 0;
        this.absX = 0;
        this.absY = 0;

        this.domHeightTimestamp = 0;
        this.domWidthTimestamp = 0;

        this.contentWidth = 0;
        this.contentHeight = 0;
        this.bottomBaseWidth = 0;
        this.topBaseHeight = 0;
        
        this.styleMap = {};
        this.tfMap = {};
                
        this.visibilityStatus = undefined;
                      
        this.hasDomNow = false;
        this.isNowVisible = false;
        this.currentStatus = 'new';
        
        this.dirtyLayout = false;
        this.originWindowEpoch = -1;
        
        this.initTargets();  
        this.restoringRuntime = false;
    }
    
    getUnappliedScroll() {
        return VisibilityUtil.getUnappliedScroll(this);
    }
    
    createViewport() {
        this.viewport = this.viewport || new Viewport();
        
        const scroll = this.getUnappliedScroll();

        const scrollTop = scroll.y;
        const scrollLeft = scroll.x;
        
        const x = -scrollLeft, y = -scrollTop;

        this.viewport.xNext = x;
        this.viewport.xNorth = x;
        this.viewport.xEast = x;
        this.viewport.xSouth = x;
        this.viewport.xWest = x;
        
        this.viewport.scrollLeft = x;
        this.viewport.scrollTop = y;     
        
        this.viewport.absX = this.absX;
        this.viewport.absY = this.absY;
        
        this.viewport.xOverflowReset = x;        
        this.viewport.xOverflowLimit = x +this.getWidth();

        this.viewport.yNext = y;
        this.viewport.yNorth = y;
        this.viewport.yWest = y;
        this.viewport.yEast = y;
        this.viewport.ySouth = y;
        
        this.viewport.flowSouth = y;
        
        this.calcContentWidthHeight();
        
        this.viewport.setContainer(this);
        
        return this.viewport;
    }
    
    calcContentWidthHeight() {
        this.contentHeight = this.viewport.ySouth - this.viewport.yNorth;
        this.contentWidth = this.viewport.xEast - this.viewport.xWest;
        this.topBaseHeight = this.viewport.yEast - this.viewport.yNorth;
        this.bottomBaseWidth = this.viewport.xSouth - this.viewport.xWest;
    }
    
    adjustViewport() {}    

    calcAbsolutePosition(x, y) {
        this.absX = TUtil.isDefined(this.val('absX')) ? this.val('absX') : this.getParent().absX + x;
        this.absY = TUtil.isDefined(this.val('absY')) ? this.val('absY') : this.getParent().absY + y;
    }
    
    calcAbsolutePositionFromDom() {
        TModelUtil.calcAbsolutePositionFromDom(this);
    }

    removeChild(child, { reset = false } = {}) {
        if (!child || !this.allChildrenMap[child.oid]) {
            return;
        }

        if (reset) {
            for (const key of this.functionTargetNames) {
                const targetValue = this.targetValues[key];

                if (targetValue?.childAction?.includes(child)) {
                    TargetUtil.resetRemovedChildTarget(this, key, child);
                }
            }
        }

        TargetUtil.resetBeforeDeletion(child);
        getManager().markTModelDeleted(child);

        TModel.visibilityEpoch++;
        this.deletedChildren.push(child);   
        this.removeFromUpdatingChildren(child);
        this.removeFromActiveChildren(child);
        this.removeFromAnimatingChildren(child);
        this.childrenUpdateFlag = true;
        this.markLayoutDirty('removeChild');        
        getLocationManager().calcChildren(this);
                   
        getRunScheduler().schedule(1, 'removeChild-' + child.oid);

        return this;
    }
    
    moveChild(child, index) {
        this.movedChildren.push({ index, child });
        
        if (child.hasDom() && child.requiresDomRelocation()) {  
            child.domOrderIndex = index;
            child.activate();
        }
                 
        this.childrenUpdateFlag = true;
        this.markLayoutDirty('moveChild');
        
        getRunScheduler().schedule(1, 'moveChild-' + this.oid + "-" + child.oid);
                           
        return this;
    }
    
    addChild(child, index = this.addedChildren.length + this.allChildrenList.length) {
        if (!child || typeof child !== 'object') {
            return this;
        }

        if (!(child instanceof TModel)) {
            const childDefinition = TUtil.cloneTargetDefinition(child);
            const foundKey = Object.keys(this.actualValues).find(key => this.actualValues[key] === child);
            
            const type = childDefinition.id || foundKey || `${this.oid}_`;

            child = TModelFactory.create(type, childDefinition, (type, targets) => new TModel(type, targets));
        }

        this.childrenUpdateFlag = true;

        if (!child.toDiscard) {
            App.tmodelIdMap[child.oid] = child;
            this.addedChildren.push({ index, child });
            child.parent = this;
            TModel.visibilityEpoch++;
            child.markLayoutDirty('addChild');

            if (child.updatingTargetList.length > 0) {
                this.addToUpdatingChildren(child);
            }

            if (child.activeTargetList.length > 0) {
                this.addToActiveChildren(child);
            }

            TargetUtil.markChildAction(this, TargetUtil.currentTargetName, child);
        }

        return this;
    }

    addSibling(sibling) {
        this.getParent().addChild(sibling);
    }
    
    removeSibling(sibling) {
        if (!sibling) {
            sibling = this.getParent().getChildren().find(child => child !== this);
        }
        this.getParent().removeChild(sibling);
    }
    
    getChildren() { 
        const state = this.state();

        if (state.deletedChildren?.length || state.addedChildren?.length || state.movedChildren?.length) {
            VisibilityUtil.invalidateBounds(this);
        }
        if (state.deletedChildren?.length > 0) {
            this.deletedChildren.forEach(child => {                
                if (this.allChildrenMap[child.oid]) {
                    const index = this.allChildrenList.indexOf(child);
                    this.lastChildrenUpdate.deletions.push(child);
                    this.allChildrenList.splice(index, 1);
                    delete this.allChildrenMap[child.oid];
                }
            });                     
                                    
            this.deletedChildren.length = 0;
        } 
        
        if (state.addedChildren?.length > 0) {
            this.addedChildren.sort((a, b) => a.index - b.index);

            this.addedChildren.forEach(({ index, child }) => {
                
                if (this.allChildrenMap[child.oid]) {
                    return;
                }

                if (index >= this.allChildrenList.length) {
                    this.allChildrenList.push(child);
                } else {
                    this.allChildrenList.splice(index, 0, child);
                }
                
                this.allChildrenMap[child.oid] = child;
 
                this.lastChildrenUpdate.additions.push({ index, child });
            });
                                    
            this.addedChildren.length = 0;            
        }
        
        if (state.movedChildren?.length > 0) {
            this.movedChildren.sort((a, b) => a.index - b.index);
            
            const deletionMap = {};
            const additionMap = {};
            this.movedChildren.forEach(({ index, child }) => {
                this.lastChildrenUpdate.deletions.push(child);
                this.lastChildrenUpdate.additions.push({ index, child });
                
                const currentIndex = this.allChildrenList.indexOf(child);
                
                if (index === currentIndex) {
                    return;
                }
                
                // A single move uses the final index, just like the bracket
                // insertion. Removing the old copy afterwards shifts it left.
                if (this.movedChildren.length === 1 && currentIndex >= 0) {
                    this.allChildrenList.splice(currentIndex, 1);
                    this.allChildrenList.splice(index, 0, child);
                    return;
                }

                if (additionMap[child.oid]) {
                    delete additionMap[child.oid];
                }

                const deleted = this.allChildrenList.splice(index, 1, child);
                
                if (!deletionMap[index] && deleted.length > 0) {
                    additionMap[deleted[0].oid] = { child: deleted[0], index: index + 1 };
                }
                if (currentIndex >= 0) {
                    deletionMap[currentIndex] = { fromIndex: currentIndex < index ? currentIndex : index, child };
                }                
                
                if (deletionMap[index]) {
                    delete deletionMap[index];
                }
            });
            Object.values(additionMap).forEach(({ index, child }) => {
                this.allChildrenList.splice(index, 0, child);
            });
                        
            Object.values(deletionMap).forEach(({ fromIndex, child }) => {
                const deleteIndex = this.allChildrenList.indexOf(child, fromIndex);
                this.allChildrenList.splice(deleteIndex, 1);
            });
           
            this.movedChildren.length = 0;
        }
        
        return this.allChildrenList;
    }

    removeChildren() {
        const children = [...this.getChildren()];

        if (children.length === 0) {
            return this;
        }

        this.markLayoutDirty("removeChildren");

        const manager = getManager();
        for (const child of children) {
            TargetUtil.resetBeforeDeletion(child);
            manager.markTModelDeleted(child);
        }

        // Preserve the host canvas when a mixed DOM/GPU container is reused.
        if (this.hasDom() && !this.hasGpuPresentation?.()) {
            this.$dom.deleteAll();
        }

        TModel.visibilityEpoch++;
        this.allChildrenList = [];
        this.allChildrenMap = {};
        this.childrenUpdateFlag = true;
        getLocationManager().calcChildren(this);
        getRunScheduler().schedule(1, 'removeChildren-' + this.oid);

        this.clearUpdatingChildren();
        this.clearActiveChildren();
        this.clearAnimatingChildren();

        return this;
    } 
    
    createExplodeChildren(key, definition = {}) {
        return ParticleExplode.createExplodeChildren(this, key, definition);
    }

    captureExplodeSource(width = this.getWidth(), height = this.getHeight(), source = this) {
        const element = ParticleExplode.resolveDomElement(source);

        return HtmlToCanvas.captureSource(element, width, height, () => this.particleRenderer?.canvasLayer);
    }

    async restoreExplodeSource() {
        const state = this.explodeChildrenState;

        if (!state || !this.hasDom()) {
            return true;
        }

        const target = this.targets[state.key] ?? {};
        const source = ParticleExplode.resolveSource(this, target.dom);
        const sourceElement = ParticleExplode.resolveDomElement(source);

        if (!sourceElement) {
            return false;
        }

        const capture = await this.captureExplodeSource(state.width, state.height, source);

        return this.particleRenderer.setExplodeSource(capture);
    }

    getExplodeFragment(childIndex) {
        const state = this.explodeChildrenState;

        if (!state) {
            return;
        }

        return ParticleExplode.getExplodeFragment(state, childIndex);
    }

    exists() {
        const parent = this.getParent();

        if (!parent) {
            return false;
        }

        parent.getChildren();

        return parent.allChildrenMap[this.oid] === this;
    }
        
    markEventDirty() {
        this.eventDirtyEpoch = getEvents().eventEpoch;

        if (this.bracket) {
            this.bracket.markEventDirty();
        }
        
        if (this.parent) {
            this.parent.markEventDirty();
        }
    }

    hasEventDirty() {
        return (this.eventDirtyEpoch ?? -1) > (this.processedEventEpoch ?? -1);
    }
    
    markLayoutDirty(key, tmodel = this) {
        if (tmodel === this) {
            if ((key === "update" && this.type === "BI") || key === "removeChildren") {
                VisibilityUtil.invalidateBounds(this);
            } else if (key === "contentWidthHeight" || key === "islandDimensions") {
                VisibilityUtil.geometryChanged(this);
            }
        }
        if (!this.dirtyLayout) {
            this.dirtyLayout = { oids: {}, count: 0 };
        }
        
        if (!this.dirtyLayout.oids[tmodel.oid]) {
            this.dirtyLayout.oids[tmodel.oid] = tmodel;
            this.dirtyLayout.count++;
        }
        
        if (tmodel === this) {
            key = tmodel.oid + "#" + key;
        }
                    
        this.dirtyLayout.lastKey = key;
        
        if (this.bracket) {
            this.bracket.markLayoutDirty(key, tmodel);    
        }
        
        if (this.parent) {
            this.parent.markLayoutDirty(key, tmodel);
        }
    }
    
    removeLayoutDirty(tmodel, oids) {
        if (this.dirtyLayout) {
            if (oids) {
                oids.forEach(oid => {
                    if (this.dirtyLayout.oids[oid]) {
                        this.dirtyLayout.count--;
                        delete this.dirtyLayout.oids[oid];
                    }
                });
            } else if (this.dirtyLayout.oids[tmodel.oid]) {
                this.dirtyLayout.count--;
                delete this.dirtyLayout.oids[tmodel.oid];
            }

            if (this.dirtyLayout.count === 0) {
               this.dirtyLayout = false; 
            }
        }
        
        if (this.bracket) {
            this.bracket.removeLayoutDirty(tmodel, oids);    
        }        
            
        if (this.parent) {
            this.parent.removeLayoutDirty(tmodel, oids);
        }            
    }
    
    getDirtyLayout() {
        return this.dirtyLayout;
    }
    
    shouldCalculateChildren() {
        if (TUtil.isDefined(this.val('calculateChildren'))) {
            return this.val('calculateChildren');
        }

        if (!this.isIncluded() || (this.isDomIsland() && !this.hasDom())) {
            return false;
        }

        const hasDirtyLayout = this.dirtyLayout !== false;
        const hasDirtyEvent = this.hasEventDirty();
        const hasDom = this.hasDom();
        const visible = this.isVisible();

        const result = this.currentStatus === 'active' || this.visibilityDirty || hasDirtyLayout || (visible && hasDirtyEvent) 
                || this.isNowVisible || (hasDom && hasDirtyEvent);

        this.currentStatus = undefined;

        return result;
    }
 
    getFirstChild() {
        return this.getChildren()[0];
    }
    
    hasChildren() {
        return this.getChildren().length > 0;
    }
    
    findChildren(type) {
        return this.getChildren().filter(child => child.type === type);
    }

    getLastChild() {
        return this.getChildren()[this.allChildrenList.length - 1];
    }
    
    getChild(t) {
        return typeof t === 'number' ? this.getChildren()[t] : this.findChild(t);
    }
    
    getChildIndex(child) {
        return this.getChildren().indexOf(child);
    }

    getChildrenOids() {
        return this.getChildren().map(o => o.oid).join(" ");
    }

    findChild(type) {
        return this.getChildren().find(child => child.type === type);
    }

    findLastChild(type) {
        return this.getChildren().findLast(child => child.type === type);
    }
    
    getChildByOid(oid) {
        this.getChildren();
        return this.allChildrenMap[oid];
    }

    getParentValue(targetName) {
        return this.parent?.val(targetName);
    }
    
    pval(targetName) {
        return this.getParentValue(targetName);
    }
    
    getParentValueAtMyIndex(targetName) {
        const parentValue = this.getParentValue(targetName);
        if (Array.isArray(parentValue)) {
            const index = this.getParent()?.getChildIndex(this);
            if (typeof index === 'number') {
                return parentValue[index];
            }
        }
        
        return parentValue;
    }
    
    getLoadedItems(targetName) {
        return this.val(TUtil.getLoadTargetName(targetName));
    }
    
    delVal(key) {
        if (VisibilityUtil.affectsBounds(key)) {
            VisibilityUtil.geometryChanged(this);
        }
        this.markLayoutDirty(`del-${key}`);
        if (key === 'isVisible' || key === 'viewportIsVisible') { TModel.visibilityEpoch++; }
        if (key.startsWith('_')) {
            delete this[key.slice(1)];
        } else {
            this._state.callbackTargets?.delete(key);
            delete this.actualValues[key];
        }
    }

    val(key, value) {
        let actual = this.actualValues;
        let lastActual = this.lastActualValues;

        key = TargetUtil.getTargetName(key);

        if (arguments.length === 2) {
            lastActual[key] = actual[key];
            if (value !== actual[key]) {
                // Remember which target supplied a callback so a fresh page can
                // rebuild it from its own code. Ordinary values need no map.
                if (TargetUtil.currentTModel === this && typeof TargetUtil.currentTargetName === 'string' &&
                    (typeof value === 'function' || (Array.isArray(value) && value.some(item => typeof item === 'function')))) {
                    const producers = this._state.callbackTargets ??= new Map();
                    producers.set(key, TargetUtil.currentTargetName);
                } else if (this._state.callbackTargets) {
                    this._state.callbackTargets.delete(key);
                }
                actual[key] = value;
                if (VisibilityUtil.affectsBounds(key)) {
                    VisibilityUtil.geometryChanged(this);
                }
                if (key === 'isVisible' || key === 'viewportIsVisible') { TModel.visibilityEpoch++; }
                this.markLayoutDirty(`val-${key}`);
            }
            return this;
        }
        
        return actual[key];
    }
    
    lastVal(key) {
        return this.lastActualValues[TargetUtil.getTargetName(key)];
    }
    
    setActual(key, value) {
        if (this.targetValues[key]) {
            this.targetValues[key].actual = value;
        }
    }

    floorVal(key) {
        return Math.floor(this.val(key) ?? 0);
    }

    getDomParent() {
        return this.val('domParent') || SearchUtil.findParentByTarget(this, 'domHolder', true);
    }
   
    getDomHolder() {
        const domHolder = this.val('domHolder');

        if (domHolder && domHolder !== true && this.$dom !== domHolder) {
            return domHolder;
        }

        const domParent = this.getDomParent();

        return domParent ? domParent.$dom : null;
    }

    debug() {
        return [
            { oid: this.oid },
            { visible: this.isVisible() },
            { viewportIsVisible: this.val('viewportIsVisible') },
            { visibilityStatus: this.visibilityStatus },
            { complete: TargetUtil.isTModelComplete(this) },
            { hasDom: this.hasDom() },
            { shouldCalculateChildren: this.shouldCalculateChildren() },
            { dirtyLayout: this.getDirtyLayout() },
            { x: this.getX() },
            { y: this.getY() },
            { width: this.getWidth() },
            { height: this.getHeight() },
            { targets: this.originalTargetNames },
            { completedTargets: Object.keys(this.targetValues).filter(key => this.targetValues[key]?.status === 'complete').length },
            { activeTargetList: this.activeTargetList },
            { updatingTargetList: this.updatingTargetList },
            { animatingMap: [ ...(this.animatingMap ? [ ...this.animatingMap.keys() ] : []) ] },
            { noDomUpdatingTargets: [ ...(this.noDomUpdatingTargets ? [ ...this.noDomUpdatingTargets ] : []) ] },
            { pendingTargets: [ ...(this.pendingTargets ? [ ...this.pendingTargets ] : []) ] },
            { styleTargetMap: [ ...(this.styleTargetMap ? [ ...this.styleTargetMap.keys() ] : []) ] },
            { asyncStyleTargetMap: [ ...(this.asyncStyleTargetMap ? [ ...this.asyncStyleTargetMap.keys() ] : []) ] },
            { passiveTargetList: this.passiveTargetList },
            { incompleteTargets: Object.keys(this.targetValues).filter(key => this.targetValues[key]?.status !== 'complete')
                    .map(key => `${key}:${this.targetValues[key]?.status}`)
            },
            { updatingChildren: this.updatingChildrenMap ? [ ...this.updatingChildrenMap.keys() ] : [] },
            { activeChildren: this.activeChildrenMap ? [ ...this.activeChildrenMap.keys() ] : [] },            
            { children: this.getChildren() },
            { visibleChildren: this.visibleChildren },
            { allVisibleChildren: this.getChildren().filter(child => child.isVisible()) },
            { allInvisibleChilden: this.getChildren().filter(child => !child.isVisible()) },
            { targetValues: this.targetValues },
            { actualValues: this.actualValues }
        ];
    }
    
    logTree() {
        TUtil.logTree(this);
    }
    
    getVisibilityState() {
        const parent = this.getRealParent();
        const explicit = this.val('isVisible');
        const viewport = this.val('viewportIsVisible');
        const epoch = TModel.visibilityEpoch;
        const cached = this.inheritedVisibilityCache;

        if (cached?.epoch === epoch && cached.parent === parent &&
                cached.explicit === explicit && cached.viewport === viewport) {
            return cached.state;
        }

        const parentState = parent?.getVisibilityState() ?? 0;
        const state = parentState === -1 || explicit === false ? -1 :
            parentState === 1 || explicit === true ? 1 :
            viewport === false ? -1 : 0;

        this.inheritedVisibilityCache = { epoch, parent, explicit, viewport, state };
        return state;
    }

    isVisible() {
        return this.getVisibilityState() !== -1;
    }

    managesOwnScroll() {
        if (TUtil.isDefined(this.val('managesOwnScroll'))) {
            return !!this.val('managesOwnScroll');
        }

        const { overflow, overflowX = overflow, overflowY = overflow } = this.actualValues;
        return overflowX === 'auto' || overflowX === 'scroll' || overflowY === 'auto' || overflowY === 'scroll'
                || !!this.allTargetMap['onScroll'] || !!this.allTargetMap['onScrollLeft'] || !!this.allTargetMap['onScrollTop']
                || !!this.allTargetMap['onContainerScroll']
                || (this.$dom?.getScrollTop() ?? 0) !== 0 
                || (this.$dom?.getScrollLeft() ?? 0) !== 0;
    }
    
    calcVisibility() {
        const before = this.actualValues.viewportIsVisible;
        const visible = VisibilityUtil.calcVisibility(this);
        // Descendants may have cached an inherited hidden state earlier in this pass.
        if (this.allChildrenList.length && before !== this.actualValues.viewportIsVisible) {
            TModel.visibilityEpoch++;
        }
        return visible;
    }
    
    validateVisibilityInParent() {
        return TUtil.isDefined(this.val('validateVisibilityInParent')) ? this.val('validateVisibilityInParent') : this.parent.managesOwnScroll();
    }

    hasDomHolderChanged() {
        return !this.reuseDomDefinition() && this.getDomHolder() && this.getDomHolder().exists() && this.$dom.parent() !== this.getDomHolder().element;
    }
    
    hasBaseElementChanged() {
        return this.hasDom() ? this.getBaseElement() !== this.$dom.getTagName() : false;
    }
    
    mount(elemTarget) {
        DomInit.mount(this, elemTarget);
        return this;
    }
    
    unmount() {
        if (this.hasDom() && this.val('sourceDom') && this.domState) {
          DomInit.restoreDomState(this.$dom.element, this.domState);
        }

        this.parent?.removeChild(this);
    }

    hasDom() {
        return !!this.$dom && this.$dom.exists();
    }
    
    isDomIsland() {
        return this.val('domIsland');
    }
    
    getRealParent() {
        return this.parent;
    }
    
    getContentHeight() {
        return this.contentHeight;
    }
    
    getContentWidth() {
        return this.contentWidth;
    }  
    
    useContentWidth() {
        return TModelUtil.useContentWidth(this);
    }
    
    useContentHeight() {
        return TModelUtil.useContentHeight(this);
    }    

    getBaseWidth() {
        return this.val('baseWidth') ?? this.getWidth();
    }
    
    getBaseHeight() {
        return this.val('baseHeight') ?? this.getHeight();
    }    
    
     getMinWidth() {
        return this.val('minWidth') ?? Math.min(this.getWidth(), this.getBaseWidth());
    }
   
    getTopBaseHeight() {
        return this.val('topBaseHeight') ?? 0;
    }

    getLayoutHeight() {
        let height = this.getHeight();

        if (!this.isDomIsland() && this.usesContentBoxSizing()) {
            height += this.getPaddingTop() + this.getPaddingBottom();
        }

        return height;
    }

    getLayoutWidth() {
        let width = this.getWidth();

        if (!this.isDomIsland() && this.usesContentBoxSizing()) {
            width += this.getPaddingLeft() + this.getPaddingRight();
        }

        return width;
    }
    
    usesContentBoxSizing() {
        return this.getBoxSizing() !== "border-box";
    }
    
    getBoxSizing() {
        return (
            this.val("boxSizing") ??
            this.val("box-sizing") ??
            this.getParentValue("boxSizing") ??
            "content-box"
        );
    }

    getContainerOverflowMode() {
        return this.val('containerOverflowMode') ?? 'auto';
    }
    
    getItemOverflowMode() {
        const mode = this.targets.itemOverflowMode;

        if (mode !== undefined) {
            return typeof mode === 'function' ? mode.call(this) : mode;
        }

        const v = this.val('itemOverflowMode');
        return v !== undefined ? v : 'auto';
    }    

    getUIDepth() {
        let depth = 0;

        let node = this.parent;
        while (node) {
            depth++;
            node = node.parent;
        }

        return depth;
    }
        
        canBeAnimated(key) {
            const target = this.targets[key];
            const originalTarget = target?.originalTModel?.targets[target.originalTargetName];
            const renderer = originalTarget?.renderer;

            return renderer !== 'manual' &&
                TargetData.isWaapiSupported(key) &&
                this.actualValues.webAnimation !== false;
        }

    isTextOnly() {
        return TUtil.isDefined(this.val('textOnly')) ? this.val('textOnly') :
            typeof this.getHtml() === 'string' && this.getHtml().trim().startsWith('<') ? false : true;
    }
    
    getHtml() {
        return this.val('html');
    }

    isInFlow() {
        return TUtil.isDefined(this.val('isInFlow')) ? this.val('isInFlow') : true;
    }

    canHandleEvent(eventName) {
        return this.allTargetMap[eventName] ? true : false;
    }

    preventDefault() {
        return TUtil.isDefined(this.val('preventDefault')) ? this.val('preventDefault') : this.getParentValue('preventDefault') || false;
    }
    
    excludeStyling() {
        return this.targets['styling'] === false;
    }
        
    getBracketThreshold() {
        return this.val('bracketThreshold');
    }
    
    getBracketSize() {
        return this.val('bracketSize');
    }
    
    shouldBeBracketed() {
        if (TUtil.isDefined(this.val('shouldBeBracketed'))) {
            return this.val('shouldBeBracketed');
        }        
        return this.getChildren().length > this.getBracketThreshold();  
    }
   
    isIncluded() {
        return this.val('isIncluded');
    }
    
    canHaveDom() {
        if (this.targets['$dom'] && !this.val('$dom')) {
            return false;
        }
        return this.val('canHaveDom');
    }
    
    requiresDomRelocation() {
        return TUtil.isDefined(this.val('requiresDomRelocation')) ? this.val('requiresDomRelocation') :
            !TUtil.isDefined(this.tfMap.x) && !TUtil.isDefined(this.tfMap.y);
    }
    
    getBaseElement() {
        return this.val('baseElement') || this.val('element') || this.$dom?.element?.tagName?.toLowerCase();
    }

    getOpacity() {
        return this.val('opacity');
    }
    
    getCenterX() {
        return (this.parent.getWidth() - this.getWidth()) / 2;
    }
    
    getCenterY() {
        return (this.parent.getHeight() - this.getHeight()) / 2;
    }    

    getX() {
        return this.val('x');
    }

    getY() {
        return this.val('y');
    }
    
    getZ() {
        return this.val('z');
    }    
             
    getPerspective() {
        return this.val('perspective');
    }  
    
    getRotate() {
        return this.val('rotate');
    }     
    
    getRotateX() {
        return this.val('rotateX');
    }    
    
    getRotateY() {
        return this.val('rotateY');
    }   
    
    getRotateZ() {
        return this.val('rotateZ');
    } 

    getScale() {
        return this.val('scale');
    }    
   
    getScaleX() {
        return this.val('scaleX');
    }    
    
    getScaleY() {
        return this.val('scaleY');
    }   
    
    getScaleZ() {
        return this.val('scaleZ');
    }    
    
    getSkewX() {
        return this.val('skewX');
    }   
    
    getSkewY() {
        return this.val('skewY');
    }    
    
    getSkewZ() {
        return this.val('skewZ');
    }      

    getMeasuringScale() {
        return this.val('measuringScale') ?? 1;
    }

    getZIndex() {
        return this.val('zIndex');
    }    

    getMarginTop() {
        return this.val("marginTop") ?? this.val("topMargin") ?? TModelUtil.getMarginValue(this, "top");
    }

    getMarginLeft() {
        return this.val("marginLeft") ?? this.val("leftMargin") ?? TModelUtil.getMarginValue(this, "left");
    }

    getMarginRight() {
        const margin = this.val("marginRight") ?? this.val("rightMargin") ?? TModelUtil.getMarginValue(this, "right");

        return margin + (this.getParentValue("gap") ?? 0);
    }

    getMarginBottom() {
        const margin = this.val("marginBottom") ?? this.val("bottomMargin") ?? TModelUtil.getMarginValue(this, "bottom");

        return margin + (this.getParentValue("gap") ?? 0);
    }

    getPaddingTop() {
        return this.val("paddingTop") ?? this.val("topPadding") ?? TModelUtil.getPaddingValue(this, "top");
    }

    getPaddingLeft() {
        return this.val("paddingLeft") ?? this.val("leftPadding") ?? TModelUtil.getPaddingValue(this, "left");
    }

    getPaddingRight() {
        return this.val("paddingRight") ?? this.val("rightPadding") ?? TModelUtil.getPaddingValue(this, "right");
    }

    getPaddingBottom() {
        return this.val("paddingBottom") ?? this.val("bottomPadding") ?? TModelUtil.getPaddingValue(this, "bottom");
    }
    
    setLayoutX(value) {
        this.x = value;
    }

    setLayoutY(value) {
        this.y = value;
    }

    getWidth() {
        if (this.isDomIsland() && this.domIslandSize) {
            return this.domIslandSize.width;
        }
        
        const hasWidth = TUtil.isDefined(this.targets.width) || TUtil.isDefined(this.targetValues.width);
        const hasDim = TUtil.isDefined(this.targets.dim) || TUtil.isDefined(this.targetValues.dim);
        const value = this.val(!hasWidth && hasDim ? 'dim' : 'width');

        if (typeof value !== 'string') {
            return value;
        }

        const parent = this.getRealParent();
        const parentWidth = parent ? parent.getWidth() : getScreenWidth();

        return TModelUtil.resolveDimension(value, parentWidth);
    }

    getHeight() {
        if (this.isDomIsland() && this.domIslandSize) {
            return this.domIslandSize.height;
        }
        
        const hasHeight = TUtil.isDefined(this.targets.height) || TUtil.isDefined(this.targetValues.height);
        const hasDim = TUtil.isDefined(this.targets.dim) || TUtil.isDefined(this.targetValues.dim);
        const value = this.val(!hasHeight && hasDim ? 'dim' : 'height');

        if (typeof value !== 'string') {
            return value;
        }

        const parent = this.getRealParent();
        const parentHeight = parent ? parent.getHeight() : getScreenHeight();

        return TModelUtil.resolveDimension(value, parentHeight);
    }

    getScrollTop() {
        return this.val('scrollTop');
    }

    getScrollLeft() {
        return this.val('scrollLeft');
    }

    getCss() {
        return this.val('css');
    }

    getStyle() {
        return this.val('style');
    }
    
    getBackground() {
        return this.val('background');
    }
    
    getBackgroundColor() {
        return this.val('backgroundColor');
    }
    
    getAttributes() {
        return this.val('attributes');
    }
    
    getInputValue() {
        return this.hasDom() ? this.$dom.value() : undefined;
    }
    
    isFormControl() {
        const t = this.getBaseElement();
        return t === 'input' || t === 'select' || t === 'textarea' || (this.$dom?.element?.isContentEditable);
    }
    
    isOverflowHidden() {
        return this.val('overflow') === 'hidden';
    }
    
    reuseDomDefinition() {
        return this.val('reuseDomDefinition');
    }

    createRuntimeSnapshot() {
        return StateUtil.createRuntimeSnapshot(this);
    }
    
    handleSpecialTarget() {
        return false;
    }
    
    handleSpecialTargetStep() {
        return false;
    }

    handleSpecialTargetEnd() {
        return false;
    }
    
    finalizeChildrenTarget() {
        return false;
    }
    
    needsReattach() {
        if (!this.hasDom()) {
            return false;
        }
                
        return this.hasDomHolderChanged() || this.hasBaseElementChanged();
    }  

    onDomAvailable() {}
}

export { TModel };