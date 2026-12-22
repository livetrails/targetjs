import { VisibilityUtil } from "./VisibilityUtil.js";
import { TModel } from "./TModel.js";
import { TModelFactory } from "./TModelFactory.js";
import { ParticleRenderer } from "./ParticleRenderer.js";
import { ParticleRuntime } from "./ParticleRuntime.js";
import { ParticleUtil } from "./ParticleUtil.js";
import { ParticleChild } from "./ParticleChild.js";
import { TargetParser } from "./TargetParser.js";
import { TargetExecutor } from "./TargetExecutor.js";
import { TargetUtil } from "./TargetUtil.js";
import { TUtil } from "./TUtil.js";
import { App, getRunScheduler } from "./App.js";

/**
 * It provides a TModel that can render instanced addChildren values on the GPU.
 */
class ParticleTModel extends TModel {
    constructor(type, targets, oid, options = {}) {
        super(type, targets, oid, options);

        this.childActualValues = [];
        this.childTargetMaps = [];

        this.particleValuesDirty = false;
        this.particleRenderRequested = false;

        // Presentation-only GPU surfaces attached to normal TModels. Unlike
        // childHandles, these DO NOT have a ParticleRuntime program or index.
        this.gpuSurfaceModels = new Set();

        this.childHandles = []; // Flat draw order (GPU indices stay stable during appends).
        this.gpuTreeRoots = []; // Separate logical hierarchy (not in draw buffers).
        this.pendingGpuGroupInitialTargets = [];
        this.childTargetValues = {};
        this.childTransitions = {};
        this.pendingGpuChildren = {};
        this.pendingImperativeCompletions = new Map();
        
        this.childRuntimePrograms = [];
        this.childRuntimeStates = [];
        this.pendingGpuChildRuntimeCounts = {};

        this.activeChildTransitionKey = undefined;
        this.gpuChildrenEnabled = false;
        this.childGeneration = 0;

        this.layoutEpoch = 0;
        this.completeLayoutEpoch = -1;
        this.layoutCompleteWaiters = [];
        this.particleSyncPromise = undefined;
        this.restoringParticleRuntime = false;

        this.particleRuntime = new ParticleRuntime(this);
        this.particleRenderer = new ParticleRenderer(this);
    }

    registerTModelSurface(model) {
        const models = this.gpuSurfaceModels ??= new Set();
        if (!model || models.has(model)) {
            return;
        }
        models.add(model);
        Object.defineProperty(model, 'gpuSurfaceOwner', {
            value: this, writable: true, configurable: true, enumerable: false
        });
        if (this.hasDom?.() && this.particleRenderer) {
            this.syncParticleRenderer()
                .then(ready => { if (ready) { this.requestParticleRender(); } })
                .catch(error => console.error(error));
        }
    }

    unregisterTModelSurface(model) {
        if (!this.gpuSurfaceModels?.delete(model)) {
            return;
        }
        model.$dom?.element?.removeAttribute?.('data-targetjs-gpu-surface');
        if (model.gpuSurfaceOwner === this) {
            model.gpuSurfaceOwner = undefined;
        }
        this.requestParticleRender();
    }

    hasGpuPresentation() {
        return this.gpuChildrenEnabled || (this.gpuSurfaceModels?.size ?? 0) > 0 ||
            (this.particleRenderer?.sharedGpuMembers?.size ?? 0) > 0;
    }

    async onDomAvailable() {
        if (this.restoringParticleRuntime) {
            return;
        }

        const ready = await this.syncParticleRenderer();

        if (ready) {
            this.particleRuntime.markPendingRenderReady();
            // Models may register their surfaces before the root has a DOM.
            // The first WebGPU frame must be presented even without particles.
            if (this.gpuSurfaceModels?.size) {
                this.requestParticleRender();
            }
        }
    }
    
    async restoreRuntimeDomDerivedState(explodeSource) {
        if (!this.gpuChildrenEnabled || !this.hasDom()) {
            this.restoringParticleRuntime = false;
            return false;
        }

        let restored = false;

        try {
            await this.waitForLayoutComplete();

            restored = await this.syncParticleRenderer();

            if (!restored) {
                return false;
            }

            if (this.explodeChildrenState) {
                restored = await this.restoreExplodeTexture(explodeSource);

                if (!restored) {
                    return false;
                }
            }

            this.particleRuntime.markRenderReady(this.childHandles.map(child => child.index));

            await this.particleRenderer.waitForPresentedFrame();
        } finally {
            this.restoringParticleRuntime = false;
       }

        return restored;
    }
    
    restoreExplodeTexture(explodeSource) {
        if (!this.explodeChildrenState) {
            return Promise.resolve(true);
        }

        if (!explodeSource) {
            return Promise.resolve(false);
        }

        return this.particleRenderer.setExplodeSource({
            bitmap: explodeSource
        });
    }
    
    disposeRuntimeDerivedState() {
        this.particleRuntime?.dispose();
        this.particleRenderer?.destroy();
    }
    
    syncParticleRenderer() {
        if (this.particleSyncPromise) {
            return this.particleSyncPromise;
        }

        this.particleSyncPromise = this.syncParticleRendererNow().finally(() => {
            this.particleSyncPromise = undefined;
        });

        return this.particleSyncPromise;
    }

    async syncParticleRendererNow() {
        if (!this.hasGpuPresentation() || !this.hasDom()) {
            return false;
        }

        const ready = this.childHandles.length ? await this.particleRenderer.setParticles(this.childHandles) : await this.particleRenderer.init();

        if (!ready) {
            return false;
        }

        const key = this.activeChildTransitionKey;

        if (!key) {
            return true;
        }

        const targetName = TargetUtil.getTargetName(key);
        const transition = this.childTransitions[targetName];

        if (!transition) {
            return true;
        }

        const applied = await this.particleRenderer.setTargetParticles(transition.values, transition.steps, transition.generation);

        if (applied && this.childTransitions[targetName] === transition) {
            this.handleSpecialTargetStep(key);
        }

        return applied;
    }

    requestParticleRender() {
        if (this.restoringParticleRuntime || !this.hasGpuPresentation() ||
                !this.isVisible() || !this.hasDom() || this.particleRenderRequested) {
            return;
        }

        this.particleRenderRequested = true;

        requestAnimationFrame(() => {
            this.particleRenderRequested = false;

            if (!this.isVisible() || !this.hasDom()) {
                return;
            }

            if (this.activeChildTransitionKey) {
                this.particleRenderer.render();
                return;
            }

            if (this.particleValuesDirty) {
                this.particleValuesDirty = false;
                this.particleRenderer.updateParticles(this.childHandles);
            } else {
                this.particleRenderer.render();
            }
        });
    }
    
    onVisibilityChange(visible) {
        if (this.restoringParticleRuntime) {
            return;
        }

        if (visible) {
            this.particleRuntime.resumeForVisibility();
        } else {
            this.particleRuntime.pauseForVisibility();
        }
    }
    
    getChildrenRenderer(definition, key = TargetUtil.currentTargetName) {
        return TargetExecutor.getRequestedChildRenderer(this, definition, key);
    }

    // Compatibility entrypoint: TargetExecutor.addNamedChild() now owns the
    // renderer/lifecycle decision. This class provides the GPU backend only.
    addActivatedChild(key, definition) {
        return TargetExecutor.addNamedChild(this, key, definition);
    }

    // Fast GPU-only node construction. This does not execute HTML, fetches,
    // sequential collections, or their target lifecycles.
    addGpuActivatedChild(key, definition) {
        const child = this.addGpuChildTree(this, TargetUtil.getTargetName(key), definition);
        if (child?.isGpuGroup && definition.isInFlow !== false &&
                !Object.hasOwn(definition, 'x') && !Object.hasOwn(definition, 'y')) {
            child.gpuAutoFlow = true;
        }
        this.layoutActivatedGpuRoots();
        this.finalizeChildrenTarget(key);
        return child;
    }

    canRenderChildren(values) {
        values = Array.isArray(values) ? values : [values];

        return values.length > 0 && values.every(value => {
            if (!value || typeof value !== "object" || Array.isArray(value)) {
                return false;
            }

            return Object.entries(value).every(([key, propertyValue]) => {
                const cleanKey = TargetUtil.getTargetName(key);

                return key === cleanKey && ParticleUtil.isGpuTarget(cleanKey) && this.canRenderChildValue(propertyValue);
            });
        });
    }

    canRenderChildValue(value) {
        if (typeof value === "function") {
            return false;
        }

        if (!TargetParser.isTargetSpecObject(value)) {
            return true;
        }

        if (typeof value.value === "function") {
            return false;
        }

        if (Array.isArray(value.value)) {
            return value.value.length >= 2;
        }

        return true;
    }

    affectsChildLayout(key) {
        return ParticleUtil.affectsChildLayout(key);
    }

    getGpuLogicalRoots() {
        const roots = [...this.gpuTreeRoots];
        const seen = new Set(roots);
        for (const child of this.childHandles) {
            if (child.parent === this && !seen.has(child)) {
                roots.push(child);
                seen.add(child);
            }
        }
        return roots;
    }

    getChild(index) {
        if (typeof index === "number") {
            const ordinary = super.getChildren();
            if (index < ordinary.length) {
                return ordinary[index];
            }
            const gpuIndex = index - ordinary.length;
            return this.gpuTreeRoots[gpuIndex] ?? this.getGpuLogicalRoots()[gpuIndex];
        }
        return super.getChild(index) ?? this.getGpuLogicalRoots().find(child => child.type === index || child.oid === index);
    }

    getChildren() {
        return [...super.getChildren(), ...this.getGpuLogicalRoots()];
    }

    getGpuDrawables() {
        return this.getGpuDrawOrder().map(index => this.childHandles[index]);
    }

    getLayoutChildren() {
        const children = super.getChildren();
        if (!this.gpuChildrenEnabled) {
            return children;
        }
        return [...children, ...(this.gpuTreeRoots ?? []).filter(root => !root.isGpuGroup)];
    }

    getChildValue(index, key) {
        const child = this.childHandles[index];

        if (!child) {
            return;
        }

        const cleanKey = ParticleUtil.getTargetName(key);

        if ((cleanKey === "x" || cleanKey === "y") && !child.allTargetMap[cleanKey]) {
            return child[cleanKey];
        }

        return child.actualValues[cleanKey];
    }

    setChildTarget(index, key, target, steps, interval, easing) {
        if (!Number.isInteger(index) || index < 0 || !TargetUtil.isSafeTargetKey(key)) {
            return;
        }
        const originalTargetName = TargetUtil.currentTargetName;
        const originalTModel = TargetUtil.currentTModel;
        const cleanKey = ParticleUtil.getTargetName(key);
        const child = this.childHandles[index];

        if (!child) {
            return;
        }
        
        if (originalTModel && originalTargetName && originalTModel !== this) {
            TargetUtil.markChildAction( originalTModel, originalTargetName, child);
        }

        child.allTargetMap[cleanKey] = key;
        this.childTargetMaps[index] = child.allTargetMap;

        // Collect imperative assignments issued synchronously by a sequential parent target.
        // Lifecycle callbacks can run after handleSpecialTarget has drained
        // that batch, so send their writes straight to the runtime.
        if (originalTModel === this && !TargetUtil.currentCallback && TargetUtil.isSafeTargetKey(originalTargetName) && originalTargetName.endsWith("$$") &&
                TargetUtil.getOwnTarget(this.targets, originalTargetName) && this.targetValues[originalTargetName]?.status !== "done") {
            const targetName = TargetUtil.getTargetName(originalTargetName);
            const targetValues = TargetUtil.getOwnTarget(this.childTargetValues, targetName) ?? (this.childTargetValues[targetName] = []);
            const childTargets = TargetUtil.ensureChildTargetMap(targetValues, index);
            const specification = TargetParser.isTargetSpecObject(target) ? { ...target } : { value: target };

            if (specification.steps === undefined && steps !== undefined) {
                specification.steps = steps;
            }

            if (specification.interval === undefined && interval !== undefined) {
                specification.interval = interval;
            }

            if (specification.easing === undefined && easing !== undefined) {
                specification.easing = easing;
            }

            childTargets[cleanKey] = specification;
            return;
        }

        this.particleRuntime.setImperativeTarget(
            index,
            cleanKey,
            target,
            steps,
            interval,
            easing,
            originalTargetName,
            originalTModel
        );
    }

    setChildValue(index, key, value, invalidateLayout = true) {
        const child = this.childHandles[index];

        if (!child) {
            return false;
        }

        const cleanKey = ParticleUtil.getTargetName(key);

        if (child.actualValues[cleanKey] === value) {
            return false;
        }

        child.actualValues[cleanKey] = value;
        if (VisibilityUtil.affectsBounds(cleanKey)) {
            this.invalidateParticleBounds(child);
        }

        if (ParticleUtil.isGpuTarget(cleanKey) || cleanKey === 'isVisible') {
            this.particleValuesDirty = true;
        }

        if (cleanKey === 'isVisible') {
            this.requestParticleRender();
        }

        if (invalidateLayout && this.affectsChildLayout(cleanKey)) {
            this.invalidateLayout();
        }

        return true;
    }

    getChildTargetValues(key) {
        return this.childTargetValues[TargetUtil.getTargetName(key)];
    }

    handleChildTargets(key, targetValues, options = {}) {
        const targetName = TargetUtil.getTargetName(key);
        const defaultSteps = Math.max(0, Number(options.steps) || 0);
        const children = [];
        let handledNonGpu = false;

        for (let index = 0; index < targetValues.length; index++) {
            const targets = targetValues[index];
            const child = this.childHandles[index];

            if (!targets || !child) {
                continue;
            }

            const transitionChild = {
                index,
                target: {},
                steps: {},
                loops: {},
                valueLists: {}
            };

            for (const [property, rawTarget] of Object.entries(targets)) {
                const targetProperty = ParticleUtil.getTargetName(property);

                if (!ParticleUtil.isGpuTarget(targetProperty)) {
                    const [value, steps] = TargetParser.getValueStepsCycles(child,targetProperty, rawTarget, 0);

                    if (!steps) {
                        this.setChildValue(index, targetProperty, value);
                        handledNonGpu = true;
                    }

                    continue;
                }

                const [value, parsedSteps] = TargetParser.getValueStepsCycles(child, targetProperty, rawTarget, 0);

                const hasOwnSteps =
                    TUtil.isDefined(rawTarget?.steps) ||
                    TargetParser.isValueStepsCycleArray(rawTarget?.value);

                const propertySteps = hasOwnSteps ? parsedSteps : defaultSteps;

                if (TargetParser.isListTarget(value)) {
                    transitionChild.valueLists[targetProperty] = value.list;
                    transitionChild.target[targetProperty] = value.list[1];
                } else {
                    transitionChild.target[targetProperty] = value;
                }

                transitionChild.steps[targetProperty] = propertySteps;
                transitionChild.loops[targetProperty] = rawTarget?.loop === true;
            }

            if (Object.keys(transitionChild.target).length) {
                children.push(transitionChild);
            }
        }

        if (!children.length) {
            if (!handledNonGpu) {
                return false;
            }

            delete this.childTargetValues[targetName];

            return {
                handled: true,
                steps: 0
            };
        }

        const segmentCount = this.getChildrenSegmentCount(children);
        const segment = this.buildChildTransitionSegment(children, 0, defaultSteps);

        this.commitImmediateChildTransitionValues(children, segment.values, segment.steps);

        if (!segment.hasSegment || segment.maxSteps === 0) {
            this.commitChildTransitionSegment(children, segment.values, segment.steps);
            delete this.childTargetValues[targetName];

            this.particleValuesDirty = true;
            this.requestParticleRender();

            return {
                handled: true,
                steps: 0
            };
        }

        const transition = {
            children,
            segmentIndex: 0,
            segmentCount,
            defaultSteps,
            initialValues: segment.initialValues,
            values: segment.values,
            steps: segment.steps,
            loops: segment.loops,
            hasLoop: segment.hasLoop,
            generation: this.childGeneration
        };

        this.childTransitions[targetName] = transition;
        this.activeChildTransitionKey = key;

        this.addChildTransitionLayoutTargets(transition);

        if (this.hasDom()) {
            this.particleRenderer.setTargetParticles(segment.values, segment.steps, transition.generation).then(applied => {
                if (applied && this.childTransitions[targetName] === transition) {
                    this.handleSpecialTargetStep(key);
                }
            });
        }

        return {
            handled: true,
            steps: segment.maxSteps
        };
    }

    commitChildTransitionSegment(children, values, steps) {
        for (const transitionChild of children) {
            const index = transitionChild.index;
            const child = this.childHandles[index];
            const childSteps = steps?.[index];

            if (!child || !childSteps) {
                continue;
            }

            let layoutChanged = false;

            for (const property of Object.keys(childSteps)) {
                const value = values[index]?.[property];
                if (child.actualValues[property] !== value && VisibilityUtil.affectsBounds(property)) {
                    this.invalidateParticleBounds(child);
                }
                child.actualValues[property] = value;

                if (ParticleUtil.affectsChildLayout(property)) {
                    child.removeFromNoDomUpdatingTargets(property);
                    layoutChanged = true;
                }
            }

            if (layoutChanged) {
                child.calcVisibility();
            }
        }
    }

    canBatchChildTarget(property, specification) {
        if (!ParticleUtil.isGpuTarget(property) || !TargetParser.isTargetSpecObject(specification)) {
            return false;
        }

        // The WebGPU shader interpolates scalar values and colors linearly. Other animation
        // options need ParticleRuntime, which resolves each property's execution separately.
        if (specification.interval !== undefined || specification.easing !== undefined || specification.pauseOn !== undefined ||
                specification.loop !== undefined || specification.cycles !== undefined) {
            return false;
        }

        if (specification.steps !== undefined && (!Number.isFinite(specification.steps) || specification.steps < 0)) {
            return false;
        }

        if (property === "backgroundColor") {
            return typeof specification.value === "string";
        }

        return typeof specification.value === "number" && Number.isFinite(specification.value);
    }

    handleSpecialTarget(key) {
        if (!this.gpuChildrenEnabled) {
            return false;
        }

        const targetName = TargetUtil.getTargetName(key);
        const targetValues = this.childTargetValues[targetName];

        if (!targetValues) {
            return false;
        }

        delete this.childTargetValues[targetName];

        const runtime = this.particleRuntime;
        // Execution ids are scoped to a child. Reuse each property's id
        // within this batch instead of creating thousands of unique keys.
        const batchId = ++runtime.imperativeSequenceCount;
        for (let index = 0; index < targetValues.length; index++) {
            const properties = targetValues[index];
            if (!properties) { continue; }
            for (const property of Object.keys(properties)) {
                const specification = properties[property];
                if (!runtime.tryStartScalar(index, property, specification, key, batchId)) {
                    runtime.setImperativeTarget(index, property, specification, undefined, undefined, undefined, key, this);
                }
            }
        }

        return false;
    }

    getRenderScrollLeft() {
        return  this.$dom?.getScrollLeft() || this.getScrollLeft() || 0;
    }

    getRenderScrollTop() {
        return  this.$dom?.getScrollTop() || this.getScrollTop() || 0;
    }    

    addChild(child, index = this.addedChildren.length + this.allChildrenList.length) {
        if (child && typeof child === "object" && !(child instanceof TModel) && ParticleUtil.isChildrenTarget(TargetUtil.currentTargetName)) {
            const renderer = this.getChildrenRenderer(child);

            if (renderer !== "dom") {
                const childDefinition = TUtil.cloneTargetDefinition(child);
                // A runtime-created child with HTML, events, fetches or nested
                // sequential targets needs ordinary TModel lifecycle. Do not
                // silently turn it into a GPU primitive and drop those targets.
                if (renderer === "gpu" &&
                        TargetExecutor.requiresFullTModel(childDefinition, new WeakSet(), TargetExecutor.canUseGpu3D(this))) {
                    const type = childDefinition.id || `${this.oid}_`;
                    const child = TargetExecutor.createRoutedTModel(this, type, childDefinition, renderer);
                    const result = super.addChild(child, index);
                    TargetExecutor.attachGpuSurface(this, child, childDefinition, renderer);
                    return result;
                }
                if (renderer === "gpu" && TargetParser.hasNestedChildren(childDefinition)) {
                    this.addGpuChildTree(this, `instance${this.gpuTreeRoots.length}`, childDefinition);
                    return this;
                }
                if (renderer === "gpu" || this.canRenderChildren(childDefinition)) {
                    const leaf = this.addGpuChild(childDefinition);
                    if (leaf) {
                        this.gpuTreeRoots.push(leaf);
                    }
                    return this;
                }
            }
        }

        return super.addChild(child, index);
    }

    addGpuChildTree(parent, name, definition) {
        const root = TargetExecutor.addChildTree(parent, name, definition, this);
        this.queueInitialGpuGroupTargets(root);
        return root;
    }

    queueInitialGpuGroupTargets(node) {
        if (!node) {
            return;
        }

        if (node.isGpuGroup) {
            for (const [key, target] of Object.entries(node.targets ?? {})) {
                const property = TargetUtil.getTargetName(key);
                if (!['x', 'y', 'z', 'translateZ', 'width', 'height', 'rotate', 'rotateX', 'rotateY', 'rotateZ', 'scale', 'opacity'].includes(property) || !TargetParser.isTargetSpecObject(target)) {
                    continue;
                }

                const steps = target.steps;
                if (steps === undefined || (typeof steps !== 'function' && !Array.isArray(steps) && !(Number(steps) > 0))) {
                    continue;
                }

                this.pendingGpuGroupInitialTargets.push({ node, key, target });
            }
        }

        for (const child of node.logicalChildren ?? []) {
            this.queueInitialGpuGroupTargets(child);
        }
    }

    cancelInitialGpuGroupTarget(node, key) {
        this.pendingGpuGroupInitialTargets = this.pendingGpuGroupInitialTargets.filter(entry =>
            entry.node !== node || TargetUtil.getTargetName(entry.key) !== TargetUtil.getTargetName(key));
    }

    startInitialGpuGroupTargets() {
        const pending = this.pendingGpuGroupInitialTargets.splice(0);
        for (const { node, key, target } of pending) {
            if (!node.exists()) {
                continue;
            }
            Promise.resolve(this.particleRuntime.setGroupTarget(node, key, target)).catch(error => console.error(error));
        }
    }

    // `dim` is TargetJS shorthand for the same width and height. GPU children
    // store those separately, so expand the alias before compiling render and
    // runtime targets. Preserve explicit width/height overrides, and put the
    // dimensions first so x()/y() functions can read them during construction.
    normalizeGpuDimensions(definition) {
        if (!Object.prototype.hasOwnProperty.call(definition, 'dim')) {
            return definition;
        }

        const { dim, ...rest } = definition;
        return {
            ...(!Object.prototype.hasOwnProperty.call(rest, 'width') ? { width: dim } : {}),
            ...(!Object.prototype.hasOwnProperty.call(rest, 'height') ? { height: dim } : {}),
            ...rest
        };
    }

    // Root and nested groups share the same GPU owner. Only drawable leaves
    // receive a GPU index; groups consume no buffer slot.
    addGpuLogicalChild(parent, name, definition) {
        definition = this.normalizeGpuDimensions(definition);
        if (definition.renderer === 'dom') {
            throw new Error("DOM nodes inside a GPU instance require a renderer boundary");
        }
        const isGroup = TargetParser.hasNestedChildren(definition);
        let node;
        if (isGroup) {
            node = new ParticleChild(this, -1);
            node.isGpuGroup = true;
            node.parent = parent;
            node.type = name;
            node.oid = `${this.oid}_group_${this.childGeneration++}`;
            node.targets = definition;
            // Resolve fixed fields before functions so parent-dependent widths
            // and heights can read already established sibling values.
            const structuralKeys = new Set(TargetParser.getNestedChildren(definition).map(([key]) => key));
            const fields = Object.entries(definition).filter(([key, value]) =>
                !structuralKeys.has(key) &&
                !/^on[A-Z]/.test(key) &&
                key !== 'asChild' &&
                key !== 'renderer' &&
                !(value && typeof value === 'object' && value.active === false)
            );
            for (const [key, value] of fields) {
                if (typeof value === 'function') {
                    continue;
                }

                const v = TargetParser.isTargetSpecObject(value) ? value.value : value;

                if (typeof v === 'function') {
                    continue;
                }

                node.actualValues[TargetUtil.getTargetName(key)] =
                    TargetParser.getInitialTargetValue(node, key, value);
            }
            for (const [key, value] of fields) {
                if (typeof value === 'function' && ParticleUtil.isGpuTarget(key)) {
                    node.actualValues[TargetUtil.getTargetName(key)] = value.call(node);
                }
            }
            // Preserve the initial positioned coordinates independently from the
            // animated target values (same baseline convention as DOM TModels).
            // Out-of-flow groups never receive a Viewport flow position.
            if (Number.isFinite(Number(node.actualValues.x))) {
                node.x = Number(node.actualValues.x);
            }
            if (Number.isFinite(Number(node.actualValues.y))) {
                node.y = Number(node.actualValues.y);
            }
            if (Object.prototype.hasOwnProperty.call(definition, 'backgroundColor')) {
                const self = this.addGpuChild({
                    x: 0, y: 0,
                    width() { return this.parent.getWidth(); },
                    height() { return this.parent.getHeight(); },
                    backgroundColor: definition.backgroundColor,
                    opacity: 1,
                    borderRadius: definition.borderRadius ?? 0
                }, node, '$self');
                node.selfParticle = self;
            }
        } else {
            node = this.addGpuChild(definition, parent, name);
        }
        if (!node) {
            return node;
        }
        if (parent === this) {
            this.gpuTreeRoots.push(node);
        } else {
            parent.logicalChildren.push(node);
        }
        return node;
    }

    // Functions on logical groups must remain responsive to the owner's layout.
    // An explicit setTarget() takes precedence over a declarative x/y/size function.
    refreshGpuGroupLayoutValues(group) {
        if (!group?.isGpuGroup) {
            return false;
        }

        let changed = false;
        for (const key of ['width', 'height', 'x', 'y']) {
            const definition = group.targets?.[key];
            if (typeof definition !== 'function') {
                continue;
            }
            const manual = key === 'x' || key === 'y'
                ? group.gpuManualPositionAxes?.[key]
                : group.gpuManualDimensionAxes?.[key];
            if (manual) {
                continue;
            }
            const value = Number(definition.call(group));
            if (!Number.isFinite(value) || ((key === 'width' || key === 'height') && value < 0)) {
                continue;
            }
            if (group.actualValues[key] !== value) {
                group.actualValues[key] = value;
                this.invalidateParticleBounds(group);
                changed = true;
            }
        }
        return changed;
    }

    // Reuse the *same Viewport implementation* used by normal DOM TModels.
    // TModel.createViewport() only requires a container-shaped object; the
    // ParticleChild supplies its margins, padding, overflow, and content metrics.
    // Unlike a DOM model, the logical group is never inserted into LocationManager.
    layoutGpuLogicalChildren(parent) {
        let changed = this.refreshGpuGroupLayoutValues(parent);
        const children = parent.logicalChildren;
        if (!children?.length) {
            return changed;
        }

        // Compute each group's responsive dimensions before the viewport decides
        // whether that child fits in the current row.
        for (const child of children) {
            changed = this.refreshGpuGroupLayoutValues(child) || changed;
        }

        const viewport = TModel.prototype.createViewport.call(parent);

        for (const child of children) {
            // ParticleChild.isInFlow() is false for nested GPU leaves because
            // they must not enter the OUTER LocationManager. Locally, use the
            // actual or declarative isInFlow flag. In particular, explosion
            // fragments are explicitly positioned out of flow: Viewport must
            // not replace their initial child.x/y with its current flow cursor.
            const participatesInFlow = (child.val('isInFlow') ?? child.targets?.isInFlow) !== false;
            if (participatesInFlow) {
                const oldX = child.x;
                const oldY = child.y;
                viewport.setCurrentChild(child);
                viewport.setLocation();
                if (viewport.isOverflow()) {
                    viewport.overflow();
                    viewport.setLocation();
                }
                if (child.x !== oldX || child.y !== oldY) {
                    this.invalidateParticleBounds(child);
                    changed = true;
                }

                if (TUtil.isNumber(child.val('appendNewLine'))) {
                    viewport.appendNewLine();
                } else {
                    viewport.nextLocation();
                }
            }

            changed = this.layoutGpuLogicalChildren(child) || changed;
        }
        parent.calcContentWidthHeight();
        return changed;
    }

    // The owner continues to position its root logical groups. Nested children
    // flow in their parent's own coordinates using TModel/Viewport, with the
    // GPU renderer composing all transforms into a single drawable buffer.
    layoutActivatedGpuRoots() {
        const roots = this.gpuTreeRoots ?? [];
        if (!roots.length) {
            return false;
        }

        let changed = false;
        for (const root of roots) {
            changed = this.refreshGpuGroupLayoutValues(root) || changed;
        }

        if (roots.some(root => root.gpuAutoFlow)) {
            const gap = Math.max(0, Number(this.val('gap')) || 0);
            const left = Number(this.getPaddingLeft?.()) || 0;
            const top = Number(this.getPaddingTop?.()) || 0;
            const right = Math.max(left, (Number(this.getWidth()) || 0) -
                (Number(this.getPaddingRight?.()) || 0));
            let x = left;
            let y = top;
            let rowHeight = 0;

            for (const root of roots) {
                if (!root.gpuAutoFlow || !root.isInFlow()) {
                    continue;
                }
                const width = Math.max(0, Number(root.getWidth()) || 0);
                const height = Math.max(0, Number(root.getHeight()) || 0);
                if (x > left && x + width > right) {
                    x = left;
                    y += rowHeight + gap;
                    rowHeight = 0;
                }
                if (!root.gpuManualPositionAxes?.x && root.actualValues.x !== x) {
                    root.actualValues.x = x;
                    this.invalidateParticleBounds(root);
                    changed = true;
                }
                if (!root.gpuManualPositionAxes?.y && root.actualValues.y !== y) {
                    root.actualValues.y = y;
                    this.invalidateParticleBounds(root);
                    changed = true;
                }
                x += width + gap;
                rowHeight = Math.max(rowHeight, height);
            }
        }

        // Run this even when no root is auto-flow (such as slider with x()).
        for (const root of roots) {
            changed = this.layoutGpuLogicalChildren(root) || changed;
        }

        if (changed) {
            this.particleValuesDirty = true;
            this.particleRenderer.boundsDirty = true;
            this.requestParticleRender();
        }
        return changed;
    }

    getGpuDrawOrder() {
        if (!this.gpuTreeRoots?.length) {
            return this.childHandles.map((child, index) => index);
        }
        const ordered = [];
        const seen = new Set();
        for (const root of this.gpuTreeRoots) {
            for (const leaf of this.getGpuDescendantLeaves(root)) {
                if (leaf.index < 0 || seen.has(leaf.index)) {
                    continue;
                }
                ordered.push(leaf.index);
                seen.add(leaf.index);
            }
        }
        // Retain compatibility with any pre-existing flat GPU children.
        for (let i = 0; i < this.childHandles.length; i++) {
            if (!seen.has(i)) {
                ordered.push(i);
            }
        }
        return ordered;
    }

    getInstance(index) {
        return this.gpuTreeRoots[index] ?? super.getChildren()[index];
    }

    getInstances() {
        return this.gpuTreeRoots.length ? this.gpuTreeRoots : super.getChildren();
    }

    getGpuDescendantLeaves(node, out = []) {
        // A drawable GPU leaf may own logical children such as explosion fragments.
        // The parent's own draw slot remains in the buffer before its descendants.
        if (node.index >= 0) {
            out.push(node);
        } else if (node.selfParticle) {
            out.push(node.selfParticle);
        }
        for (const child of node.logicalChildren) {
            this.getGpuDescendantLeaves(child, out);
        }
        return out;
    }

    expandGpuChildren(node, key, value) {
        // Match the ordinary children lifecycle: register -> finalize -> render.
        // A later activation must not leave pending GPU children unfinalized.
        return TargetUtil.withContext(this, 'children', () => {
            TargetExecutor.addChildrenTree(node, key, value, this);
            // Layout before the first render so new GPU leaves never briefly
            // overlap at (0, 0) while waiting for the next owner layout pass.
            this.layoutActivatedGpuRoots();
            this.finalizeChildrenTarget('children');
            this.requestParticleRender();
        });
    }

    // Produce GPU fragments inside an existing drawable child's logical hierarchy.
    // No DOM capture or secondary TModel/canvas is needed for solid-color sources.
    explodeGpuChild(node, key = 'explodeChildren') {
        if (!node?.exists() || node.gpuOwner !== this) {
            return Promise.resolve(false);
        }

        const target = node.targets[key];
        if (!target || target.renderer === 'dom') {
            throw new Error('GPU explodeChildren requires renderer: "gpu" on a GPU child.');
        }

        const resolve = value => typeof value === 'function' ? value.call(node) : value;
        const source = resolve(target.source ?? target.dom) ?? node;
        const sourceWidth = Number(source?.getWidth?.() ?? node.getWidth());
        const sourceHeight = Number(source?.getHeight?.() ?? node.getHeight());

        if (!(sourceWidth > 0) || !(sourceHeight > 0)) {
            throw new RangeError('GPU explodeChildren requires positive source dimensions.');
        }

        const countValue = resolve(target.instances);
        const count = countValue === undefined ? undefined : Math.floor(Number(countValue));
        const maxFragments = 20000;
        if (count !== undefined && (!Number.isFinite(count) || count < 0 || count > maxFragments)) {
            throw new RangeError(`GPU explodeChildren instances must be between 0 and ${maxFragments}.`);
        }

        const sourceColor = source?.val?.('backgroundColor') ??
            source?.val?.('background') ?? node.val('backgroundColor') ??
            node.val('background') ?? '#ffffff';
        const fragments = [];
        let nextX = 0;
        let rowY = 0;
        let rowHeight = 0;
        const epsilon = 1e-7;

        // Plan everything before mutating the live GPU draw buffer.
        for (let i = 0; i < (count ?? maxFragments); i++) {
            const raw = typeof target.value === 'function'
                ? target.value.call(node, i)
                : target.value ?? {};

            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
                throw new TypeError(`GPU explodeChildren fragment ${i} must be an object.`);
            }

            const numeric = (property, fallback) => {
                const value = raw[property] === undefined ? fallback : raw[property];
                return Number(typeof value === 'function' ? value.call(node, i) : value);
            };

            const requestedWidth = numeric('width', 10);
            const requestedHeight = numeric('height', 10);
            if (!(requestedWidth > 0) || !(requestedHeight > 0)) {
                throw new RangeError(`GPU explodeChildren fragment ${i} requires positive width and height.`);
            }

            if (raw.x === undefined && nextX >= sourceWidth - epsilon) {
                nextX = 0;
                rowY += rowHeight;
                rowHeight = 0;
            }

            if (count === undefined && rowY >= sourceHeight - epsilon) {
                break;
            }

            const x = numeric('x', nextX);
            const y = numeric('y', rowY);
            if (!Number.isFinite(x) || !Number.isFinite(y) ||
                    x < 0 || y < 0 || x >= sourceWidth || y >= sourceHeight) {
                throw new RangeError(`GPU explodeChildren fragment ${i} lies outside its source.`);
            }

            const width = Math.min(requestedWidth, sourceWidth - x);
            const height = Math.min(requestedHeight, sourceHeight - y);
            fragments.push({
                ...raw,
                x, y, width, height,
                isInFlow: false,
                // Image/texture sampling is not implemented for GPU-child sources.
                // Render a shape using the source color rather than a DOM screenshot.
                image: false,
                // DOM accepts `background`; normalize it for WebGPU's `backgroundColor`.
                backgroundColor: raw.backgroundColor ?? raw.background ?? sourceColor
            });

            if (raw.x === undefined) {
                nextX = x + width;
            }
            rowHeight = Math.max(rowHeight, y - rowY + height);
        }

        return TargetUtil.withContext(this, key, () => {
            // Find prior fragments in the logical tree rather than an extra list.
            // That also works after a runtime snapshot has been restored.
            const prefix = `${TargetUtil.getTargetName(key)}[`;
            const previous = node.logicalChildren.filter(child => child.type?.startsWith(prefix));
            for (const existing of previous) {
                if (existing.exists()) {
                    this.removeGpuLogicalChild(existing);
                }
            }

            for (let i = 0; i < fragments.length; i++) {
                const fragment = this.addGpuChildTree(node, `${key}[${i}]`, fragments[i]);
                if (!fragment) {
                    throw new Error(`Unable to create GPU explosion fragment ${i}.`);
                }
            }

            if (!fragments.length) {
                return Promise.resolve(true);
            }

            const result = this.finalizeChildrenTarget(key);
            return result?.renderReady
                ? result.renderReady.then(values => values.every(value => value === true))
                : Promise.resolve(true);
        });
    }

    removeGpuLogicalChild(node) {
        const leaves = this.getGpuDescendantLeaves(node);
        const dispose = current => {
            if (current.isGpuGroup) {
                this.particleRuntime?.cancelGroupTargets(current);
            }
            current.disposed = true;
            for (const child of current.logicalChildren) {
                dispose(child);
            }
        };
        for (const leaf of leaves) {
            this.removeChild(leaf);
        }
        const siblings = node.parent === this ? this.gpuTreeRoots : node.parent?.logicalChildren;
        const index = siblings?.indexOf(node) ?? -1;
        if (index >= 0) {
            siblings.splice(index, 1);
        }
        dispose(node);
        if (node.parent === this && node.gpuAutoFlow) {
            this.layoutActivatedGpuRoots();
        }
        return this;
    }

    addGpuChild(definition, logicalParent = this, name) {
        definition = this.normalizeGpuDimensions(definition);
        const originalTargetName = TargetUtil.currentTargetName;
        const index = this.childHandles.length;

        this.gpuChildrenEnabled = true;

        const handle = new ParticleChild(this, index);
        handle.gpuOwner = this;
        handle.parent = logicalParent;
        handle.targets = definition;
        if (name) {
            handle.type = name;
        }
        handle.oid = `${this.oid}_${this.childGeneration}`;
        
        this.childHandles[index] = handle;
        this.childActualValues[index] = handle.actualValues;
        this.childTargetMaps[index] = handle.allTargetMap;

        try {
            const gpuDefinition = Object.fromEntries(Object.entries(definition).filter(([key, value]) =>
                key !== 'renderer' && key !== 'asChild' &&
                !/^on[A-Z]/.test(key) &&
                (value?.active !== false || TargetParser.isTargetSpecObject(value))
            ));
            const compiled = this.prepareInitialGpuChildRuntime(ParticleUtil.compileChildDefinition(handle, gpuDefinition), gpuDefinition);
            const child = this.createGpuChild(compiled.renderDefinition);

            if (!child) {
                this.childHandles.pop();
                this.childActualValues.pop();
                this.childTargetMaps.pop();

                return false;
            }

            Object.assign(handle.actualValues, child.initial);

            // Keep the original local position in child.x/y, separate from
            // actualValues.x/y which change during setTarget animations.
            // Viewport may subsequently replace these for in-flow children.
            if (Number.isFinite(Number(handle.actualValues.x))) {
                handle.x = Number(handle.actualValues.x);
            }
            if (Number.isFinite(Number(handle.actualValues.y))) {
                handle.y = Number(handle.actualValues.y);
            }

            this.childActualValues[index] = handle.actualValues;
            this.childTargetMaps[index] = handle.allTargetMap;

            this.particleRuntime.registerChild(index, originalTargetName, compiled);

            const pending = this.pendingGpuChildren[originalTargetName] ??= {
                key: originalTargetName,
                children: []
            };

            pending.children.push({
                index,
                ...child
            });

            this.childGeneration++;
            this.childrenUpdateFlag = true;
            VisibilityUtil.invalidateBounds(this);
            this.markLayoutDirty("addGpuChild");

            App.tmodelIdMap[handle.oid] = handle;

            return handle;
        } catch (error) {
            this.childHandles.pop();
            this.childActualValues.pop();
            this.childTargetMaps.pop();
            this.childRuntimePrograms.pop();
            this.childRuntimeStates.pop();

            throw error;
        }
    }
    
    prepareInitialGpuChildRuntime(compiled, definition) {
        for (const [key, specification] of Object.entries(definition)) {
            if (specification?.active === false || TargetUtil.getTargetName(key) !== key ||
                    !TargetParser.isTargetSpecObject(specification) || !ParticleUtil.isGpuTarget(key)) {
                continue;
            }

            const value = specification.value;
            const hasValues = Array.isArray(value) && value.length > 1;
            const steps = specification.steps;
            const hasSteps = Array.isArray(steps) ? steps.some(step => Number(step) > 0) : Number(steps) > 0;

            if (!hasValues && !hasSteps) {
                continue;
            }

            // Function-valued targets are already compiled for ParticleRuntime.
            if (typeof value === "function") {
                continue;
            }

            const targetName = ParticleUtil.getTargetName(key);
            const initialValue = TUtil.isDefined(specification.initialValue)
                ? specification.initialValue : hasValues ? value[0] : value;

            const runtimeTarget = compiled.runtimeTargets.find(target => target.key === key && target.mode === "immediate");

            // Initial animations belong to the child, not to the parent's GPU transition.
            compiled.renderDefinition[targetName] = initialValue;

            if (runtimeTarget) {
                runtimeTarget.requiresRuntime = true;
                runtimeTarget.requiresInitialResolution = false;
                runtimeTarget.renderable = true;
                runtimeTarget.target = { ...specification };
            } else {
                compiled.runtimeTargets.push({
                    key,
                    targetName,
                    mode: "immediate",
                    target: { ...specification },
                    requiresRuntime: true,
                    requiresInitialResolution: false,
                    renderable: true
                });
            }
        }

        return compiled;
    }


    removeChildren() {
        // Logical GPU children do not live in the DOM child list. Remove
        // from the end so earlier particles keep their draw-buffer slots.
        const roots = this.getGpuLogicalRoots();
        for (let i = roots.length - 1; i >= 0; i--) {
            this.removeChild(roots[i]);
        }
        return super.removeChildren();
    }

    removeChild(child) {
        if (child instanceof ParticleChild && child.isGpuGroup) {
            return this.removeGpuLogicalChild(child);
        }

        if (!this.gpuChildrenEnabled || !(child instanceof ParticleChild)) {
            return super.removeChild(child);
        }

        // A drawable GPU node can also own children (e.g. impact fragments).
        // Remove its logical subtree before removing its draw-buffer slot.
        for (const descendant of [...(child.logicalChildren || [])]) {
            if (descendant.exists()) {
                this.removeGpuLogicalChild(descendant);
            }
        }

        const index = this.childHandles[child.index] === child ? child.index : this.childHandles.indexOf(child);

        if (index < 0) {
            return;
        }

        if (App.tmodelIdMap[child.oid] === child) {
            delete App.tmodelIdMap[child.oid];
        }

        this.particleRuntime.removeChild(index);

        // Source rectangles are indexed by draw-buffer slot. Compact them
        // with the particles, keeping the surviving tiles' original crops.
        const burst = this.explodeChildrenState;
        if (burst?.renderer === 'gpu') {
            const tile = index - burst.firstExplodeChild;
            if (tile < 0) {
                burst.firstExplodeChild--;
            } else if (tile < burst.count) {
                // Older snapshots use a uniform grid without a rectangle list.
                burst.fragments ??= Array.from({ length: burst.count }, (_, i) =>
                    this.getExplodeFragment(burst.firstExplodeChild + i));
                burst.fragments.splice(tile, 1);
                burst.count--;
            }
        }

        this.childHandles.splice(index, 1);
        this.childActualValues.splice(index, 1);
        this.childTargetMaps.splice(index, 1);

        this.removeChildFromTransitions(index);

        for (const targetValues of Object.values(this.childTargetValues)) {
            targetValues?.splice(index, 1);
        }

        child.index = -1;
        child.disposed = true;
        const siblings = child.parent === this ? this.gpuTreeRoots : child.parent?.logicalChildren;
        const logicalIndex = siblings?.lastIndexOf(child) ?? -1;
        if (logicalIndex >= 0) {
            siblings.splice(logicalIndex, 1);
        }
        
        for (let i = index; i < this.childHandles.length; i++) {
            this.childHandles[i].index = i;
        }

        if (!this.childHandles.length) {
            TargetUtil.releaseChildReferences(this, item => item?.gpuOwner === this && item.disposed);
        }
        this.childGeneration++;
        this.particleValuesDirty = true;
        this.invalidateLayout();
        VisibilityUtil.invalidateBounds(this);
        this.markLayoutDirty("removeGpuChild");
        this.requestParticleRender();

        return this;
    }

    removeChildFromTransitions(index) {
        for (const transition of Object.values(this.childTransitions)) {
            transition.initialValues?.splice(index, 1);
            transition.values?.splice(index, 1);
            transition.steps?.splice(index, 1);
            transition.loops?.splice(index, 1);

            if (transition.children) {
                transition.children = transition.children.filter(child => child.index !== index);

                for (const child of transition.children) {
                    if (child.index > index) {
                        child.index--;
                    }
                }
            }
        }

        for (const pending of Object.values(this.pendingGpuChildren)) {
            if (!pending?.children) {
                continue;
            }

            pending.children = pending.children.filter(child => child.index !== index);

            for (const child of pending.children) {
                if (child.index > index) {
                    child.index--;
                }
            }
        }
    }

    isTargetEnabled(key) {
        const target = this.targets[key];

        if (ParticleUtil.isChildrenTarget(key) && target?.waitForChildren === true &&
                this.isExecuted(key) && this.particleRuntime.hasPending(key)) {
            return false;
        }

        return super.isTargetEnabled(key);
    }

    activateGpuChildTarget(index, key) {
        return this.particleRuntime.activateTarget(index, key);
    }

    createGpuChild(definition) {
        const initial = {};
        const target = {};
        const steps = {};
        const loops = {};
        const valueLists = {};

        let hasTransition = false;

        for (const [property, value] of Object.entries(definition)) {
            const resolved = this.resolveInitialChildProperty(value);

            if (!resolved) {
                return;
            }

            initial[property] = resolved.initialValue;
            target[property] = resolved.targetValue;

            if (resolved.steps !== undefined) {
                steps[property] = resolved.steps;
            }

            if (resolved.valueList) {
                valueLists[property] = resolved.valueList;
            }

            if (resolved.loop) {
                loops[property] = true;
            }

            if (resolved.valueList?.length > 1 || resolved.initialValue !== resolved.targetValue) {
                hasTransition = true;
            }
        }

        return {
            initial,
            target,
            steps,
            loops,
            valueLists,
            hasTransition
        };
    }

    finalizeChildrenTarget(key) {
        const pending = this.pendingGpuChildren[key];
        if (!ParticleUtil.isChildrenTarget(key) &&
            !TargetParser.isExplodeChildrenTarget(key) && !pending) {
            return false;
        }

        if (!pending?.children.length) {
            return false;
        }

        this.invalidateLayout();
        delete this.pendingGpuChildren[key];

        const childIndexes = pending.children.map(child => child.index);

        const runtimeIndexes = childIndexes.filter(index => {
            const state = this.childRuntimeStates[index];
            return state && !state.done;
        });

        for (const index of runtimeIndexes) {
            this.particleRuntime.queueStart(index);
        }

        let renderReady;
        if (this.hasDom()) {
            const childHandles = pending.children.map(({ index }) => this.childHandles[index]);
            const particlesReady = this.particleRenderer.setParticles(this.childHandles);

            renderReady = TargetParser.isExplodeChildrenTarget(key) && this.explodeCapturePromise
                ? Promise.all([particlesReady, this.explodeCapturePromise])
                : Promise.all([particlesReady]);

            renderReady.then(results => {
                if (results.some(result => result !== true)) {
                    return;
                }

                const liveIndexes = childHandles
                    .filter(child => child && child.index >= 0 && this.childHandles[child.index] === child)
                    .map(child => child.index);

                this.particleRuntime.markRenderReady(liveIndexes);
            }).catch(error => console.error(error));
        }

        return {
            handled: true,
            steps: 0,
            renderReady
        };
    }

    addChildTransitionLayoutTargets(transition) {
        for (const transitionChild of transition.children) {
            const index = transitionChild.index;
            const child = this.childHandles[index];
            const childSteps = transition.steps?.[index];

            if (!child || !childSteps) {
                continue;
            }

            for (const [property, steps] of Object.entries(childSteps)) {
                if (steps > 0 && ParticleUtil.affectsChildLayout(property)) {
                    child.addToNoDomUpdatingTargets(property);
                }
            }
        }
    }

    catchupChildLayoutTargets(child) {
        if (!child?.noDomUpdatingTargets?.size || child.index < 0) {
            return false;
        }

        const key = this.activeChildTransitionKey;

        if (!key) {
            return false;
        }

        const targetName = TargetUtil.getTargetName(key);
        const transition = this.childTransitions[targetName];

        if (!transition || transition.generation !== this.childGeneration) {
            return false;
        }

        const index = child.index;
        const initialValues = transition.initialValues?.[index];
        const targetValues = transition.values?.[index];
        const childSteps = transition.steps?.[index];

        if (!initialValues || !targetValues || !childSteps) {
            return false;
        }

        const currentStep = Math.max(0, Number(this.getTargetStep(key)) || 0);
        let changed = false;

        for (const property of [...child.noDomUpdatingTargets]) {
            if (!ParticleUtil.affectsChildLayout(property)) {
                child.removeFromNoDomUpdatingTargets(property);
                continue;
            }

            const initialValue = initialValues[property];
            const targetValue = targetValues[property];
            const steps = Math.max(0, Number(childSteps[property]) || 0);

            if (!TUtil.isDefined(initialValue) || !TUtil.isDefined(targetValue)) {
                child.removeFromNoDomUpdatingTargets(property);
                continue;
            }

            const progress = steps === 0 ? 1 : Math.min(1, currentStep / steps);
            const value = initialValue + (targetValue - initialValue) * progress;

            if (child.actualValues[property] !== value) {
                child.actualValues[property] = value;
                this.invalidateParticleBounds(child);
                changed = true;
            }

            if (progress === 1) {
                child.removeFromNoDomUpdatingTargets(property);
            }
        }

        return changed;
    }

    advanceChildTransitionSegment(key, transition) {
        if (!transition || !Array.isArray(transition.children) || !Number.isInteger(transition.segmentIndex) || !Number.isInteger(transition.segmentCount)) {
            return false;
        }

        const nextSegmentIndex = transition.segmentIndex + 1;

        if (nextSegmentIndex >= transition.segmentCount) {
            return false;
        }

        this.commitChildTransitionSegment(transition.children, transition.values, transition.steps);
        this.particleRenderer.completeTransition();

        const segment = this.buildChildTransitionSegment(transition.children, nextSegmentIndex, transition.defaultSteps);

        transition.segmentIndex = nextSegmentIndex;
        transition.initialValues = segment.initialValues;
        transition.values = segment.values;
        transition.steps = segment.steps;
        transition.loops = segment.loops;

        this.commitImmediateChildTransitionValues(transition.children, segment.values, segment.steps);
        this.addChildTransitionLayoutTargets(transition);

        const targetValue = this.targetValues[key];

        if (targetValue) {
            targetValue.steps = segment.maxSteps;
        }

        this.resetTargetStep(key);
        this.resetTargetInitialValue(key);
        this.setTargetStatus(key, "updating");

        if (this.hasDom()) {
            this.particleRenderer.setTargetParticles(segment.values, segment.steps, transition.generation).then(applied => {
                if (applied && this.childTransitions[TargetUtil.getTargetName(key)] === transition) {                  
                    this.handleSpecialTargetStep(key);
                } 
            });
        }

        return true;
    }

    buildChildTransitionSegment(children, segmentIndex, defaultSteps) {
        const initialValues = new Array(this.childHandles.length);
        const values = this.childHandles.map(child => child?.actualValues);
        const steps = new Array(this.childHandles.length);
        const loops = new Array(this.childHandles.length);

        let maxSteps = 0;
        let hasSegment = false;
        let hasLoop = false;

        for (const transitionChild of children) {
            const index = transitionChild.index;
            const child = this.childHandles[index];

            if (!child) {
                continue;
            }

            const current = {
                ...child.actualValues,
                x: this.getChildValue(index, "x"),
                y: this.getChildValue(index, "y")
            };
            let initial;
            let target;
            let childSteps;
            let childLoops;

            for (const property of Object.keys(transitionChild.target)) {
                const valueList = transitionChild.valueLists[property];
                let value;

                if (valueList) {
                    if (segmentIndex >= valueList.length - 1) {
                        continue;
                    }

                    value = valueList[segmentIndex + 1];
                } else {
                    if (segmentIndex !== 0 || current[property] === transitionChild.target[property]) {
                        continue;
                    }

                    value = transitionChild.target[property];
                }

                const propertySteps = this.getChildPropertySteps(transitionChild, property, segmentIndex, defaultSteps);

                initial ||= {};
                target ||= { ...current };
                childSteps ||= {};
                childLoops ||= {};

                initial[property] = current[property];
                target[property] = value;
                childSteps[property] = propertySteps;
                childLoops[property] = transitionChild.loops[property] === true;

                maxSteps = Math.max(maxSteps, propertySteps);
                hasSegment = true;

                if (childLoops[property]) {
                    hasLoop = true;
                }
            }

            if (target) {
                initialValues[index] = initial;
                values[index] = target;
                steps[index] = childSteps;
                loops[index] = childLoops;
            }
        }

        return {
            initialValues,
            values,
            steps,
            loops,
            maxSteps,
            hasSegment,
            hasLoop
        };
    }

    getChildPropertySteps(child, property, segmentIndex, defaultSteps) {
        const steps = child.steps[property];

        if (Array.isArray(steps)) {
            if (!steps.length) {
                return defaultSteps;
            }

            return Math.max(0, Number(steps[segmentIndex % steps.length]) || 0);
        }

        return steps !== undefined ? Math.max(0, Number(steps) || 0) : defaultSteps;
    }

    getChildSegmentCount(child) {
        let count = 0;

        for (const valueList of Object.values(child.valueLists)) {
            count = Math.max(count, valueList.length - 1);
        }

        return count;
    }

    getChildrenSegmentCount(children) {
        let count = 0;

        for (const child of children) {
            count = Math.max(count, this.getChildSegmentCount(child));
        }

        return count;
    }

    getActiveChildTransition() {
        if (!this.activeChildTransitionKey) {
            return;
        }

        const targetName = TargetUtil.getTargetName(this.activeChildTransitionKey);

        return this.childTransitions[targetName];
    }

    handleSpecialTargetStep(key) {
        const targetName = TargetUtil.getTargetName(key);
        const transition = this.childTransitions[targetName];

        if (!transition || transition.generation !== this.childGeneration) {
            return false;
        }

        if (this.isVisible()) {
            this.particleRenderer.setTransitionStep(this.getTargetStep(key));
        }

        return true;
    }

    handleSpecialTargetEnd(key) {
        const targetName = TargetUtil.getTargetName(key);
        const transition = this.childTransitions[targetName];

        if (!transition) {
            return false;
        }

        if (transition.generation !== this.childGeneration) {
            this.particleRenderer.completeTransition();

            delete this.childTransitions[targetName];
            delete this.childTargetValues[targetName];

            if (this.activeChildTransitionKey === key) {
                this.activeChildTransitionKey = undefined;
            }

            this.particleValuesDirty = true;
            this.requestParticleRender();

            return true;
        }

        if (this.advanceChildTransitionSegment(key, transition)) {
            return true;
        }

        if (transition.hasLoop) {
            this.restartChildTransition(key, transition);
            return true;
        }

        this.commitChildTransitionSegment(transition.children, transition.values, transition.steps);
        this.particleRenderer.completeTransition();

        delete this.childTransitions[targetName];
        delete this.childTargetValues[targetName];

        if (this.activeChildTransitionKey === key) {
            this.activeChildTransitionKey = undefined;
        }

        return true;
    }

    resolveInitialChildProperty(value) {
        if (!TargetParser.isTargetSpecObject(value)) {
            return {
                initialValue: value,
                targetValue: value,
                valueList: undefined,
                steps: undefined,
                loop: false
            };
        }

        const targetValue = value.value;

        const steps = Array.isArray(value.steps)
            ? value.steps.map(step => Math.max(0, Number(step) || 0))
            : value.steps !== undefined
                ? Math.max(0, Number(value.steps) || 0)
                : undefined;

        const loop = value.loop === true;

        if (Array.isArray(targetValue)) {
            if (targetValue.length < 2) {
                return;
            }

            return {
                initialValue: targetValue[0],
                targetValue: targetValue[1],
                valueList: [...targetValue],
                steps,
                loop
            };
        }

        return {
            initialValue: targetValue,
            targetValue,
            valueList: undefined,
            steps: 0,
            loop
        };
    }

    restartChildTransition(key, transition) {
        if (!transition?.hasLoop) {
            return false;
        }

        this.resetTargetStep(key);
        this.resetTargetInitialValue(key);
        this.setTargetStatus(key, "updating");

        this.addChildTransitionLayoutTargets(transition);
        this.handleSpecialTargetStep(key);

        return true;
    }

    shouldBeBracketed() {
        if (this.gpuChildrenEnabled) {
            return false;
        }

        return super.shouldBeBracketed();
    }

    shouldCalculateChildren() {
        if (!this.gpuChildrenEnabled) {
            return super.shouldCalculateChildren();
        }

        const dirty = this.getDirtyLayout();
        // An unmounted group can be waiting for its first canvas. Its initial
        // visibility transition alone should not keep re-laying out every leaf.
        const waitingForDisplay = dirty?.count === 1 && dirty.oids[this.oid] === this &&
            (dirty.lastKey === this.oid + "#isNowVisible" || dirty.lastKey === this.oid + "#childBounds") &&
            !this.isVisible() && !this.hasDom() && !this.isNowInvisible && !this.childrenUpdateFlag;
        if (!this.visibilityDirty && (!dirty || waitingForDisplay) &&
                this.completeLayoutEpoch === this.layoutEpoch && !this.hasLayoutStateChanged()) {
            this.currentStatus = undefined;
            this.requestParticleRender();

            return false;
        }

        return super.shouldCalculateChildren();
    }

    getLayoutState() {
        return [
            this.getWidth(),
            this.getHeight(),
            this.val("gap"),
            this.getPaddingTop(),
            this.getPaddingRight(),
            this.getPaddingBottom(),
            this.getPaddingLeft(),
            this.getContainerOverflowMode()
        ];
    }

    markLayoutComplete(epoch) {        
        if (epoch !== this.layoutEpoch) {
            return;
        }

        // Reflow on container width/gap changes as well as on insertion.
        this.layoutActivatedGpuRoots();
        this.completeLayoutEpoch = epoch;
        this.completeLayoutState = this.getLayoutState();

        if (this.particleRuntime.resolveInitialTargets()) {
            this.requestParticleRender();

            if (this.completeLayoutEpoch !== this.layoutEpoch) {
                getRunScheduler().schedule(0, `particleInitialTargets-${this.oid}`);
                return;
            }
        }
        
        this.particleRenderer.updateCanvasLayerWidthHeight();

        this.resolveLayoutCompleteWaiters();
        this.particleRuntime.startReady();

        const key = this.activeChildTransitionKey;

        if (!key) {
            return;
        }

        const targetName = TargetUtil.getTargetName(key);
        const transition = this.childTransitions[targetName];

        if (!transition) {
            return;
        }

        const layoutProperties = ["x", "y", "width", "height"];

        for (let index = 0; index < this.childHandles.length; index++) {
            const child = this.childHandles[index];

            if (!child) {
                continue;
            }

            let target = transition.values[index];

            if (!target || target === child.actualValues) {
                target = { ...child.actualValues };
                transition.values[index] = target;
            }

            const childSteps = transition.steps[index] ??= {};

            for (const property of layoutProperties) {
                if (Object.prototype.hasOwnProperty.call(childSteps, property)) {
                    continue;
                }

                const value = this.getChildValue(index, property);

                if (!TUtil.isDefined(value)) {
                    continue;
                }

                target[property] = value;
                childSteps[property] = 0;
            }
        }

        if (transition.generation !== this.childGeneration || this.restoringParticleRuntime || !this.hasDom()) {
            return;
        }

        const isCurrentTransition = () => {
            return this.activeChildTransitionKey === key &&
                this.childTransitions[targetName] === transition &&
                transition.generation === this.childGeneration;
        };

        this.particleRenderer.setTargetParticles(transition.values, transition.steps, transition.generation).then(applied => {
            if (applied && isCurrentTransition()) {               
                this.handleSpecialTargetStep(key);
            }
        });
    }

    commitImmediateChildTransitionValues(children, values, steps) {
        let changed = false;

        for (const transitionChild of children) {
            const index = transitionChild.index;
            const child = this.childHandles[index];
            const childSteps = steps?.[index];

            if (!child || !childSteps) {
                continue;
            }

            let layoutChanged = false;

            for (const [property, propertySteps] of Object.entries(childSteps)) {
                if (propertySteps !== 0) {
                    continue;
                }

                const value = values[index]?.[property];

                if (child.actualValues[property] === value) {
                    continue;
                }

                child.actualValues[property] = value;
                changed = true;
                if (VisibilityUtil.affectsBounds(property)) {
                    this.invalidateParticleBounds(child);
                }

                if (ParticleUtil.affectsChildLayout(property)) {
                    layoutChanged = true;
                }
            }

            if (layoutChanged) {
                child.calcVisibility();
            }
        }

        return changed;
    }

    hasLayoutStateChanged() {
        const current = this.getLayoutState();
        const previous = this.completeLayoutState;

        if (!previous || current.length !== previous.length) {
            return true;
        }

        return current.some((value, index) => value !== previous[index]);
    }

    invalidateParticleBounds(child) {
        // GPU writes bypass TModel.val. A transform on a group affects only
        // the draw slots beneath it, not unrelated groups in this canvas.
        const first = VisibilityUtil.childChanged(this, child);
        if (first || (this.visibilityStatus?.selfVisible === false && !this.dirtyLayout)) {
            this.markLayoutDirty("childBounds");
        }
    }

    invalidateLayout() {
        this.layoutEpoch++;
    }

    getParticleCount() {
        return this.childHandles.length;
    }

    getRuntimeSnapshotFields() {
        const serialize = node => ({
            isGroup: node.isGpuGroup,
            type: node.type,
            oid: node.oid,
            index: node.isGpuGroup ? undefined : node.index,
            selfIndex: node.selfParticle?.index,
            actualValues: node.isGpuGroup ? { ...node.actualValues } : undefined,
            animations: node.isGpuGroup ? this.particleRuntime.snapshotGroupAnimations(node) : undefined,
            targets: node.isGpuGroup ? node.targets : undefined,
            deferredChildren: node.deferredChildren,
            collectionCounts: node.collectionCounts,
            gpuAutoFlow: node.gpuAutoFlow,
            gpuManualPositionAxes: node.gpuManualPositionAxes && { ...node.gpuManualPositionAxes },
            gpuManualDimensionAxes: node.gpuManualDimensionAxes && { ...node.gpuManualDimensionAxes },
            children: node.logicalChildren.map(serialize)
        });
        return {
            gpuLogicalTreeStates: this.gpuTreeRoots.map(serialize),
            childHandleRuntimeStates: this.childHandles.map(child => ({
                oid: child.oid,
                x: child.x,
                y: child.y,
                targets: child.targets,
                targetValues: child.targetValues,
                updatingTargetList: [...child.updatingTargetList],
                activeTargetList: [...child.activeTargetList],
                noDomUpdatingTargets: child.noDomUpdatingTargets ? new Set(child.noDomUpdatingTargets) : undefined,
                pendingTargets: child.pendingTargets
            }))
        };
    }

    excludeRuntimeSnapshotField(key) {
        return key === 'gpuTreeRoots' || key === 'gpuSurfaceModels' ||
            ParticleUtil.isTransientRuntimeField(key);
    }
    
    restoreRuntimeDerivedState() {
        this.particleRenderer.destroy();

        this.childActualValues ||= [];
        this.childTargetMaps ||= [];
        const childHandleRuntimeStates = this.childHandleRuntimeStates || [];

        this.pendingGpuGroupInitialTargets = [];
        this.childHandles = this.childActualValues.map((values, index) => {
            const child = new ParticleChild(this, index);
            const runtimeState = childHandleRuntimeStates[index];
            child.oid = runtimeState?.oid ?? child.oid;
            
            const targetMap = this.childTargetMaps[index] || {};

            Object.assign(child.actualValues, values);
            Object.assign(child.allTargetMap, targetMap);
            
            child.x = runtimeState?.x ?? child.x;
            child.y = runtimeState?.y ?? child.y;

            if (runtimeState) {
                Object.assign(child.targets, runtimeState.targets);
                Object.assign(child.targetValues, runtimeState.targetValues);

                for (const key of runtimeState.updatingTargetList || []) {
                    child.updatingTargetList.push(key);
                    child.updatingTargetMap[key] = true;
                }

                child.activeTargetList.push(...(runtimeState.activeTargetList || []));

                child.noDomUpdatingTargets = runtimeState.noDomUpdatingTargets
                    ? new Set(runtimeState.noDomUpdatingTargets)
                    : undefined;

                child.pendingTargets = runtimeState.pendingTargets ?? false;
            }

            this.childActualValues[index] = child.actualValues;
            this.childTargetMaps[index] = child.allTargetMap;

            return child;
        });

        delete this.childHandleRuntimeStates;

        const restoredGroups = new Map();
        const restoreNode = (state, parent) => {
            let node;
            if (state.isGroup) {
                node = new ParticleChild(this, -1);
                node.isGpuGroup = true;
                node.actualValues = { ...state.actualValues };
                node.targets = state.targets || {};
                node.deferredChildren = state.deferredChildren;
                node.collectionCounts = state.collectionCounts;
                if (state.animations?.length) { restoredGroups.set(node, state.animations); }
            } else {
                node = this.childHandles[state.index];
                if (!node) {
                    return undefined;
                }
            }
            node.parent = parent;
            node.gpuOwner = this;
            node.type = state.type;
            node.oid = state.oid;
            node.gpuAutoFlow = state.gpuAutoFlow === true;
            node.gpuManualPositionAxes = state.gpuManualPositionAxes && { ...state.gpuManualPositionAxes };
            node.gpuManualDimensionAxes = state.gpuManualDimensionAxes && { ...state.gpuManualDimensionAxes };
            node.logicalChildren = (state.children || []).map(child => restoreNode(child, node)).filter(Boolean);
            if (state.selfIndex !== undefined) {
                node.selfParticle = this.childHandles[state.selfIndex];
                if (node.selfParticle) {
                    node.selfParticle.parent = node;
                    node.selfParticle.gpuOwner = this;
                }
            }
            return node;
        };
        this.gpuTreeRoots = (this.gpuLogicalTreeStates || [])
            .map(state => restoreNode(state, this)).filter(Boolean);
        delete this.gpuLogicalTreeStates;

        this.childGeneration = Number.isInteger(this.childGeneration) ? this.childGeneration : 0;
        this.particleValuesDirty = false;
        this.particleRenderRequested = false;
        this.pendingGpuChildren = {};

        this.layoutEpoch = 0;
        this.completeLayoutEpoch = -1;
        this.completeLayoutState = undefined;

        this.layoutCompleteWaiters = [];
        this.particleSyncPromise = undefined;

        this.restoringParticleRuntime = true;

        this.particleRuntime = new ParticleRuntime(this);
        this.particleRuntime.prepareRestore(restoredGroups);

        this.particleRenderer = new ParticleRenderer(this);
    }

    waitForLayoutComplete() {
        if (this.completeLayoutEpoch === this.layoutEpoch) {
            return Promise.resolve();
        }

        return new Promise(resolve => {
            this.layoutCompleteWaiters.push(resolve);
        });
    }

    resolveLayoutCompleteWaiters() {
        const waiters = this.layoutCompleteWaiters.splice(0);

        for (const resolve of waiters) {
            resolve();
        }
    }
}

function isParticleTModel(targets) {
    if (!targets || !TUtil.webGpuAvailable || TUtil.webGpuDeviceFailed) {
        return false;
    }

    if (targets.renderer === 'gpu') {
        return true;
    }
    // A lifecycle/DOM boundary may intentionally contain GPU collections.
    // Honor the explicit DOM renderer for THIS node and let its children pick
    // their own renderer, rather than making the container a ParticleTModel.
    if (targets.renderer === 'dom') {
        return false;
    }

    for (const [key, target] of Object.entries(targets)) {
        if (TargetParser.isExplodeChildrenTarget(key)) {
            if (target?.renderer !== "dom") {
                return true;
            }

            continue;
        }

        if (!ParticleUtil.isChildrenTarget(key)) {
            continue;
        }

        if (!target || typeof target !== "object") {
            continue;
        }

        if (target.renderer === "gpu") {
            return true;
        }

        if (target.renderer === "dom") {
            continue;
        }

        if (TUtil.isDefined(target.instances)) {
            return true;
        }
    }

    return false;
}

function createParticleTModel(type, targets, oid, options = {}) {
    return new ParticleTModel(type, targets, oid, options);
}

TModelFactory.register(isParticleTModel, createParticleTModel);

export { ParticleTModel };