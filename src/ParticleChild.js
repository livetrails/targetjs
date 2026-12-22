import { TModelUtil } from "./TModelUtil.js";
import { TargetUtil } from "./TargetUtil.js";
import { VisibilityUtil } from "./VisibilityUtil.js";

/**
 * It provides a lightweight logical child for the GPU implemenation.
 */
class ParticleChild {
    constructor(parent, index) {
        this.parent = parent;
        this.gpuOwner = parent;
        this.index = index;
        this.logicalChildren = [];
        this.isGpuGroup = false;
        this.disposed = false;

        this.isLightweightChild = true;

        this.type = `${parent.type}_`;
        this.oid = `${parent.oid}_gpu_${index}`;

        this.x = 0;
        this.y = 0;
        this.absX = 0;
        this.absY = 0;

        this.targets = {};
        this.targetValues = {};
        this.allTargetMap = {};

        this.actualValues = {};

        this.visibilityStatus = undefined;
        this.noDomUpdatingTargets = undefined;

        this.updatingTargetList = [];
        this.activeTargetList = [];
        this.activatedTargets = [];
        this.updatingTargetMap = {};

        this.runtimeState = {
            updatingTargetList: this.updatingTargetList,
            activeTargetList: this.activeTargetList,
            activatedTargets: this.activatedTargets,
            fetchActionTargetList: [],
            lastChildrenUpdate: {
                additions: [],
                deletions: []
            }
        };

        this.pendingTargets = false;

        this.currentStatus = undefined;
        this.dirtyLayout = false;
    }

    state() {
        return this.runtimeState;
    }

    isTargetImperative(key) {
        return this.targetValues[key]?.isImperative === true;
    }

    isComplete() {
        return TargetUtil.isTModelComplete(this);
    }

    val(key, value) {
        const cleanKey = TargetUtil.getTargetName(key);

        if (arguments.length === 2) {
            if (this.isGpuGroup) {
                // An explicit group target owns its axis: neither auto-flow nor
                // a reactive sizing function may overwrite an animation.
                if (cleanKey === 'x' || cleanKey === 'y') {
                    (this.gpuManualPositionAxes ??= {})[cleanKey] = true;
                } else if (cleanKey === 'width' || cleanKey === 'height') {
                    (this.gpuManualDimensionAxes ??= {})[cleanKey] = true;
                }
                if (this.actualValues[cleanKey] !== value) {
                    this.actualValues[cleanKey] = value;
                    this.gpuOwner.particleValuesDirty = true;
                    if (['x', 'y', 'width', 'height', 'scale'].includes(cleanKey)) {
                        this.gpuOwner.invalidateLayout();
                    }
                    if (VisibilityUtil.affectsBounds(cleanKey)) {
                        this.gpuOwner.invalidateParticleBounds(this);
                    }
                    this.gpuOwner.requestParticleRender();
                }
            } else {
                this.gpuOwner.setChildValue(this.index, cleanKey, value);
            }

            return this;
        }

        return this.actualValues[cleanKey];
    }

    getParent() {
        return this.parent;
    }

    getRealParent() {
        return this.parent;
    }

    getParentValue(key) {
        return this.parent?.val(key);
    }

    pval(key) {
        return this.getParentValue(key);
    }

    exists() {
        return !this.disposed && (this.isGpuGroup ||
            (this.index >= 0 && this.gpuOwner?.childHandles[this.index] === this));
    }

    hasAnimatingTargets() {
        return false;
    }

    hasAnimatingChildren() {
        return false;
    }

    hasUpdatingChildren() {
        return false;
    }

    hasActiveChildren() {
        return false;
    }

    getChildren() {
        return this.logicalChildren;
    }

    getChild(name) {
        return typeof name === 'number' ? this.logicalChildren[name] :
            this.logicalChildren.find(child => child.type === name);
    }

    hasChildren() {
        return this.logicalChildren.length > 0;
    }

    // Logical parenting is recursive; storage and drawing stay on gpuOwner.
    addChild(definition, name) {
        return this.gpuOwner.addGpuChildTree(this, name ?? `child${this.logicalChildren.length}`, definition);
    }

    removeChild(child) {
        return this.gpuOwner.removeGpuLogicalChild(child);
    }

    clearUpdatingChildren() {
        this.updatingTargetList.length = 0;
    }

    clearActiveChildren() {
        this.activeTargetList.length = 0;
    }

    clearAnimatingChildren() {}

    cancelAnimation({ mode = "hold" } = {}) {
        return this.gpuOwner?.particleRuntime?.cancelChildAnimation(this, mode) ?? false;
    }

    hasEventDirty() {
        return false;
    }

    markEventDirty() {}

    markLayoutDirty(key) {
        this.gpuOwner?.markLayoutDirty?.(`gpuChild-${this.index}-${key}`);
    }

    removeLayoutDirty() {}

    getDirtyLayout() {
        return false;
    }

    getX() {
        return this.actualValues.x ?? this.x;
    }

    getY() {
        return this.actualValues.y ?? this.y;
    }

    getWidth() {
        return this.val("width") ?? 0;
    }

    getHeight() {
        return this.val("height") ?? 0;
    }

    getBaseWidth() {
        return this.getWidth();
    }

    getBaseHeight() {
        return this.getHeight();
    }

    getMinWidth() {
        return this.getWidth();
    }

    getTopBaseHeight() {
        return 0;
    }

    getMeasuringScale() {
        return this.val("measuringScale") ?? 1;
    }

    getMarginTop() {
        return this.val("marginTop") ?? this.val("topMargin") ?? 0;
    }

    getMarginLeft() {
        return this.val("marginLeft") ?? this.val("leftMargin") ?? 0;
    }

    getMarginRight() {
        const margin = this.val("marginRight") ?? this.val("rightMargin") ?? 0;

        return margin + (this.getParentValue("gap") ?? 0);
    }

    getMarginBottom() {
        const margin = this.val("marginBottom") ?? this.val("bottomMargin") ?? 0;

        return margin + (this.getParentValue("gap") ?? 0);
    }

    getTopMargin() {
        return this.getMarginTop();
    }

    getLeftMargin() {
        return this.getMarginLeft();
    }

    getRightMargin() {
        return this.getMarginRight();
    }

    getBottomMargin() {
        return this.getMarginBottom();
    }

    getItemOverflowMode() {
        return this.val("itemOverflowMode") ?? "auto";
    }

    getContainerOverflowMode() {
        return this.val('containerOverflowMode') ?? 'auto';
    }

    // TModel.createViewport() works on a logical GPU child without creating
    // an extra TModel or DOM. Logical GPU groups have no independent scroll.
    getUnappliedScroll() {
        return { x: 0, y: 0 };
    }

    calcContentWidthHeight() {
        const viewport = this.viewport;
        if (!viewport) {
            return;
        }
        this.contentHeight = viewport.ySouth - viewport.yNorth;
        this.contentWidth = viewport.xEast - viewport.xWest;
        this.topBaseHeight = viewport.yEast - viewport.yNorth;
        this.bottomBaseWidth = viewport.xSouth - viewport.xWest;
    }
    
    managesOwnScroll() {
        return false;
    }

    isInFlow() {
        if (this.parent !== this.gpuOwner) {
            return false;
        }

        return this.val("isInFlow") ?? true;
    }

    isIncluded() {
        return true;
    }

    useContentWidth() {
        return false;
    }

    useContentHeight() {
        return false;
    }

    getContentWidth() {
        return this.contentWidth ?? 0;
    }

    getContentHeight() {
        return this.contentHeight ?? 0;
    }

    hasDom() {
        return false;
    }

    isDomIsland() {
        return false;
    }

    reuseDomDefinition() {
        return false;
    }

    requiresDom() {
        return false;
    }

    requiresDomRelocation() {
        return false;
    }

    hasDomHolderChanged() {
        return false;
    }

    hasBaseElementChanged() {
        return false;
    }

    getHtml() {
        return this.val("html");
    }

    excludeDefaultStyling() {
        return true;
    }

    excludeStyling() {
        return true;
    }

    addToStyleTargetList() {}

    calcAbsolutePosition(x, y) {
        if (this.parent?.gpuOwner === this.gpuOwner) {
            // Nested GPU leaves have local coordinates. Their logical parents
            // never participate in the TModel layout pass, so parent.absX/Y
            // cannot be used to derive their absolute position.
            const position = this.gpuOwner.particleRenderer.getParticlePosition(this);
            this.absX = (this.gpuOwner.absX ?? 0) + position.x;
            this.absY = (this.gpuOwner.absY ?? 0) + position.y;
            return;
        }

        this.absX = (this.parent?.absX ?? 0) + x;
        this.absY = (this.parent?.absY ?? 0) + y;
    }

    getVisibilityState() {
        const parentState = this.getRealParent()?.getVisibilityState() ?? 0;

        if (parentState === -1) {
            return -1;
        }

        const explicit = this.val('isVisible');

        if (explicit === false) {
            return -1;
        }

        if (explicit === true || parentState === 1) {
            return 1;
        }

        return this.val('viewportIsVisible') === false ? -1 : 0;
    }

    isVisible() {
        return this.getVisibilityState() !== -1;
    }

    calcVisibility() {
        // Nested groups and leaves do not have their own viewport/layout
        // hierarchy. Testing their parent-local coordinates with the normal
        // TModel visibility checker incorrectly hides parts of the GPU scene.
        // The GPU canvas clips them, and getComposedParticleValues() handles
        // visibility inherited from logical ancestor groups.
        if (this.isGpuGroup || this.parent?.gpuOwner === this.gpuOwner) {
            return this.val("isVisible") !== false;
        }

        const parent = this.parent;

        if (!parent) {
            return false;
        }

        const scale = (parent.getMeasuringScale() || 1) * this.getMeasuringScale();
        const x = this.absX;
        const y = this.absY;
        const width = scale * this.getWidth();
        const height = scale * this.getHeight();
        const rect = VisibilityUtil.getRect(x, y, width, height, this.actualValues);
        const status = VisibilityUtil.checkVisibility(this, rect);

        this.actualValues.viewportIsVisible = status.isVisible;

        return status.isVisible;
    }
    
    addToNoDomUpdatingTargets(key) {
        const cleanKey = TargetUtil.getTargetName(key);
        const noDomTargets = this.noDomUpdatingTargets ||= new Set();

        if (noDomTargets.has(cleanKey)) {
            return false;
        }

        noDomTargets.add(cleanKey);

        this.gpuOwner?.addToUpdatingChildren(this);

        return true;
    }
    
    removeFromNoDomUpdatingTargets(key) {
        if (!this.noDomUpdatingTargets) {
            return false;
        }

        const removed = this.noDomUpdatingTargets.delete(
            TargetUtil.getTargetName(key)
        );

        if (!this.noDomUpdatingTargets.size) {
            this.noDomUpdatingTargets = undefined;
            this.gpuOwner?.removeFromUpdatingChildren(this);
        }

        return removed;
    }

    catchupNoDomLayoutTargets() {
        return this.gpuOwner?.catchupChildLayoutTargets(this);
    }

    validateVisibilityInParent() {
        return true;
    }

    setLayoutX(value) {
        if (this.x === value) {
            return;
        }

        this.x = value;
        this.gpuOwner.particleValuesDirty = true;
    }

    setLayoutY(value) {
        if (this.y === value) {
            return;
        }

        this.y = value;
        this.gpuOwner.particleValuesDirty = true;
    }

    setTarget(key, value, steps, interval, easing) {
        if (key && typeof key === 'object' && !Array.isArray(key)) {
            for (const [k, v] of Object.entries(key)) {
                this.setTarget(k, v, value, steps, interval);
            }
            return this;
        }

        if (this.isGpuGroup) {
            const originalTargetName = TargetUtil.currentTargetName;
            const originalTModel = TargetUtil.currentTModel;
            const cleanKey = TargetUtil.getTargetName(key);

            if (originalTModel && originalTargetName && originalTModel !== this) {
                TargetUtil.markChildAction(originalTModel, originalTargetName, this);
            }

            // A group is a logical node without a GPU draw index. Animate its
            // own transform rather than changing each descendant's targets.
            this.gpuOwner.cancelInitialGpuGroupTarget?.(this, cleanKey);
            this.gpuOwner.particleRuntime.setGroupTarget(
                this, cleanKey, value, steps, interval, easing,
                originalTargetName, originalTModel
            );
            return this;
        }

        const originalTargetName = TargetUtil.currentTargetName;
        const originalTModel = TargetUtil.currentTModel;
        if (this.gpuOwner === originalTModel && originalTargetName) {
            TargetUtil.markChildAction(originalTModel, originalTargetName, this);
        }

        const cleanKey = TargetUtil.getTargetName(key);
        this.allTargetMap[cleanKey] = key;
        this.gpuOwner.setChildTarget(this.index, key, value, steps, interval, easing);
        return this;
    }

    activateTarget(key) {
        if (this.isGpuGroup) {
            const collection = Object.entries(this.deferredChildren || {})
                .find(([name]) => TargetUtil.getTargetName(name) === TargetUtil.getTargetName(key));
            if (collection) {
                delete this.deferredChildren[collection[0]];
                this.gpuOwner.expandGpuChildren(this, collection[0], { ...collection[1], active: true });
            }
            return this;
        }
        this.gpuOwner.activateGpuChildTarget(this.index, key);

        return this;
    }

    getLayoutHeight() {
        let height = this.getHeight();

        if (this.usesContentBoxSizing()) {
            height += this.getPaddingTop() + this.getPaddingBottom();
        }

        return height;
    }

    getLayoutWidth() {
        let width = this.getWidth();

        if (this.usesContentBoxSizing()) {
            width += this.getPaddingLeft() + this.getPaddingRight();
        }

        return width;
    }
    
    addToUpdatingTargets(key) {
        if (this.updatingTargetMap[key]) {
            return;
        }

        this.updatingTargetMap[key] = true;
        this.updatingTargetList.push(key);
        this.gpuOwner?.addToUpdatingChildren(this);
    }

    removeFromUpdatingTargets(key) {
        if (!this.updatingTargetMap[key]) {
            return;
        }

        delete this.updatingTargetMap[key];

        const index = this.updatingTargetList.indexOf(key);

        if (index >= 0) {
            this.updatingTargetList.splice(index, 1);
        }

        if (!this.updatingTargetList.length) {
            this.gpuOwner?.removeFromUpdatingChildren(this);
        }
    }    

    usesContentBoxSizing() {
        return this.getBoxSizing() !== "border-box";
    }

    getBoxSizing() {
        return this.val("boxSizing") ?? this.val("box-sizing") ?? this.getParentValue("boxSizing") ?? "content-box";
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
}

export { ParticleChild };