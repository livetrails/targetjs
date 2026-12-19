
import { TargetParser } from "./TargetParser.js";
import { TModel } from "./TModel.js";
import { TUtil } from "./TUtil.js";
import { getRunScheduler } from "./App.js";

class ParticleExplode {

    static createExplodeChildren(tmodel, key, definition = {}) {
        const needsDomImage = childDefinition => {
            if (childDefinition.image === false) {
                return false;
            }

            if (childDefinition.image === true) {
                return true;
            }

            const color = childDefinition.backgroundColor;

            // A fixed background color does not need a captured image.
            return !(typeof color === 'string' && color.trim() !== '');
        };
        
        const target = tmodel.targets[key] ?? {};
        const requestedRenderer = target.renderer ?? "gpu";
        // GPU fragments need a GPU-capable host, not merely an available device.
        // An explicitly DOM host or an unavailable/failed GPU uses DOM fragments.
        const canUseGpu = TUtil.webGpuAvailable && !TUtil.webGpuDeviceFailed &&
            Array.isArray(tmodel.childHandles) &&
            typeof tmodel.addGpuChild === 'function' &&
            typeof tmodel.finalizeChildrenTarget === 'function' &&
            typeof tmodel.particleRenderer?.setExplodeSource === 'function';
        const renderer = requestedRenderer === 'gpu' && !canUseGpu ? 'dom' : requestedRenderer;
        
        if (renderer !== "gpu" && renderer !== "dom") {
            throw new Error(`Unsupported explodeChildren renderer: ${renderer}`);
        }

        const valueFactory = typeof target.value === "function" ? target.value : typeof definition === "function" ? definition : undefined;
        const sharedDefinition = valueFactory ? undefined : definition;

        const source = ParticleExplode.resolveSource(tmodel, target.source);
        const sourceElement = ParticleExplode.resolveDomElement(source);
        const gpuSource = ParticleExplode.isGpuChildSource(source);

        if (!sourceElement && !gpuSource) {
            throw new Error("explodeChildren.source must resolve to a DOM-backed source or a live GPU ParticleChild.");
        }

        const { width: uiWidth, height: uiHeight } = ParticleExplode.getSourceDimensions(source, sourceElement);

        if (!Number.isFinite(uiWidth) || !Number.isFinite(uiHeight) || uiWidth <= 0 || uiHeight <= 0) {
            throw new RangeError("explodeChildren requires positive, resolved source dimensions.");
        }

        const resolveDimension = (name, value, index) => {
            const initial = typeof value === 'function' ? value.call(tmodel, index) : value;
            const number = Number(TargetParser.getInitialTargetValue(tmodel, name, initial));

            if (!Number.isFinite(number) || ((name === 'width' || name === 'height') && number <= 0)) {
                throw new RangeError(`explodeChildren fragment ${index} requires a valid ${name}.`);
            }

            return number;
        };

        const firstExplodeChild = renderer === "gpu" ? tmodel.childHandles.length : tmodel.getChildren().length;
        const requestedCount = TUtil.isDefined(target.instances) ? TargetParser.getTargetInstances(tmodel, key, target) : undefined;

        // A full-screen 20px grid may be thousands of elements. In DOM fallback,
        // coarsen automatic grids to at most ~300 fragments instead of throwing.
        // Explicit instances retain their requested count and the existing cap.
        const domFragmentLimit = 300;
        const domColumns = Math.min(domFragmentLimit,
            Math.max(1, Math.floor(Math.sqrt(domFragmentLimit * uiWidth / uiHeight))));
        const domRows = Math.max(1, Math.floor(domFragmentLimit / domColumns));
        const domMinWidth = Math.ceil(uiWidth / domColumns);
        const domMinHeight = Math.ceil(uiHeight / domRows);

        const state = {
            key,
            renderer,
            columns: undefined,
            rows: undefined,
            count: 0,
            width: uiWidth,
            height: uiHeight,
            particleWidth: undefined,
            particleHeight: undefined,
            firstExplodeChild,
            fragments: []
        };

        const planned = [];
        const maxFragments = renderer === 'gpu' ? 20000 : 300;
        const epsilon = 1e-7;
        let nextX = 0;
        let rowY = 0;
        let rowHeight = 0;

        while (requestedCount === undefined ? rowY < uiHeight - epsilon : planned.length < requestedCount) {
            const index = planned.length;

            if (index >= maxFragments) {
                throw new RangeError(`explodeChildren exceeded ${maxFragments} fragments. Specify instances or larger dimensions.`);
            }

            const raw = valueFactory ? valueFactory.call(tmodel, index) : sharedDefinition ?? {};

            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                throw new TypeError(`explodeChildren.value(${index}) must return a child definition object.`);
            }

            const childDefinition = TUtil.cloneTargetDefinition({
                ...raw,
                width: raw.width ?? 20,
                height: raw.height ?? 20,
                isInFlow: raw.isInFlow ?? false
            });

            let requestedWidth = resolveDimension("width", childDefinition.width, index);
            let requestedHeight = resolveDimension("height", childDefinition.height, index);
            if (renderer === 'dom' && requestedCount === undefined) {
                requestedWidth = Math.max(requestedWidth, domMinWidth);
                requestedHeight = Math.max(requestedHeight, domMinHeight);
            }

            const layoutX = nextX;
            const layoutY = rowY;

            const x = TUtil.isDefined(childDefinition.x) ? resolveDimension("x", childDefinition.x, index) : layoutX;
            const y = TUtil.isDefined(childDefinition.y) ? resolveDimension("y", childDefinition.y, index) : layoutY;


            const layoutWidth = Math.min(requestedWidth, uiWidth - x);
            const layoutHeight = Math.min(requestedHeight, uiHeight - y);

            if (layoutWidth <= epsilon || layoutHeight <= epsilon) {
                if (requestedCount !== undefined) {
                    throw new RangeError(`explodeChildren cannot fit fragment ${index} within the source dimensions.`);
                }

                break;
            }

            if (x < 0 || x >= uiWidth || y < 0 || y >= uiHeight) {
                throw new RangeError(`explodeChildren fragment ${index} starts outside the source image (${x}, ${y}).`);
            }

            const width = Math.min(requestedWidth, uiWidth - x);
            const height = Math.min(requestedHeight, uiHeight - y);

            childDefinition.x = x;
            childDefinition.y = y;
            childDefinition.width = width;
            childDefinition.height = height;

            // Preserve both the image rectangle and the generated layout position.
            state.fragments.push({ index, x, y, width, height, layoutX, layoutY });
            planned.push(childDefinition);

            nextX += layoutWidth;
            rowHeight = Math.max(rowHeight, layoutHeight);

            if (nextX >= uiWidth - epsilon) {
                nextX = 0;
                rowY += rowHeight;
                rowHeight = 0;
            }
        }

        state.count = state.fragments.length;
        tmodel.explodeChildrenState = state;

        const needsCapture = planned.some(needsDomImage);
        // Use the original image pixels when a TModel's CSS background is
        // painted by WebGPU (and intentionally hidden from DOM screenshots).
        // A normal DOM-backed source still uses the existing capture method.
        const gpuRenderer = source?.gpuSurfaceOwner?.particleRenderer;
        const gpuImageUrl = gpuRenderer?.constructor?.getBackgroundImageUrl?.(
            source?.val?.('backgroundImage'));
        const capturePromise = needsCapture
            ? (gpuSource
                ? Promise.resolve(ParticleExplode.captureGpuChildSource(source, uiWidth, uiHeight))
                : gpuImageUrl
                    ? gpuRenderer.captureTModelSurface(source, uiWidth, uiHeight).then(capture =>
                        capture ?? tmodel.captureExplodeSource(uiWidth, uiHeight, source))
                    : tmodel.captureExplodeSource(uiWidth, uiHeight, source))
            : undefined;
        const domChildren = [];

        for (let index = 0; index < planned.length; index++) {
            const childDefinition = planned[index];
            const { x, y, layoutX, layoutY } = state.fragments[index];

            if (renderer === "gpu") {
                if (!tmodel.addGpuChild(childDefinition)) {
                    throw new Error(`Could not create GPU fragment ${index}.`);
                }

                const child = tmodel.childHandles[firstExplodeChild + index];

                child.layoutX = layoutX;
                child.layoutY = layoutY;

                child.targets.excludeXYCalc = true;
                child.setLayoutX(x);
                child.setLayoutY(y);

                continue;
            }

            const useImage = needsDomImage(childDefinition);

            if (useImage) {
                childDefinition.backgroundImage = {
                    enabledOn: false,
                    value() {
                        const color = this.val('backgroundColor');

                        return !TUtil.isDefined(color) || color === '' ? `url("${state.imageUrl}")`  : 'none';
                    }
                };

                childDefinition.backgroundSize = `${uiWidth}px ${uiHeight}px`;
                childDefinition.backgroundPosition = `-${x}px -${y}px`;
                childDefinition.backgroundRepeat = "no-repeat";
            }

            const previousCount = tmodel.addedChildren.length;
            // Keep this resolved DOM choice when the host is a ParticleTModel.
            // Its addChild() must not select GPU again for a solid-color fragment.
            tmodel.addChild({ ...childDefinition, renderer: 'dom' });

            const child = tmodel.addedChildren[previousCount]?.child;

            if (!child) {
                throw new Error(`Could not create DOM fragment ${index}.`);
            }

            child.layoutX = layoutX;
            child.layoutY = layoutY;

            child.targets.excludeXYCalc = true;
            child.setLayoutX(x);
            child.setLayoutY(y);

            if (useImage) {
                domChildren.push(child);
            }
        }

        tmodel.explodeCapturePromise = capturePromise
            ? capturePromise.then(capture => ParticleExplode.applyExplodeCapture(tmodel, state, capture, domChildren))
                .catch(error => {
                    if (tmodel.explodeChildrenState === state) {
                        state.captureError = error;
                    }

                    console.error("Could not prepare explode image:", error);
                    return false;
                })
            : undefined;

        if (renderer === "gpu") {
            return tmodel.finalizeChildrenTarget(key);
        }
    }

    static async applyExplodeCapture(tmodel, state, capture, children) {
        if (tmodel.explodeChildrenState !== state) {
            return false;
        }

        if (state.renderer === "gpu") {
            return tmodel.particleRenderer.setExplodeSource(capture);
        }

        const imageUrl = capture.canvas.toDataURL("image/png");
        const image = new Image();

        image.src = imageUrl;
        await image.decode();

        if (tmodel.explodeChildrenState !== state) {
            return false;
        }

        state.imageUrl = imageUrl;
        tmodel.getChildren();

        for (const child of children) {
            if (tmodel.allChildrenMap[child.oid] !== child) {
                continue;
            }

            child.targets.backgroundImage.enabledOn = true;
            child.addToActiveTargets("backgroundImage");
        }

        tmodel.markLayoutDirty("domExplodeImagesReady");
        getRunScheduler().schedule(1, `dom-explode-${tmodel.oid}`);

        return true;
    }

    static resolveSource(tmodel, dom) {
        if (typeof dom === "function") {
            dom = dom.call(tmodel);
        }

        return dom ?? tmodel;
    }

    static resolveDomElement(source) {
        if (source instanceof Element) {
            return source;
        }

        if (source instanceof TModel) {
            return source.$dom?.element;
        }

        if (source?.element instanceof Element) {
            return source.element;
        }
    }

    static isGpuChildSource(source) {
        return source?.isLightweightChild === true && Number.isInteger(source.index) && source.index >= 0 &&
            source.gpuOwner?.childHandles?.[source.index] === source;
    }

    // Capture a solid-colour GPU particle without requiring a DOM element.
    // The once-per-explosion canvas is only a texture source: the fragments still render on WebGPU.
    static captureGpuChildSource(source, width, height) {
        const color = source.val('backgroundColor') ?? source.val('background');

        if (typeof color !== 'string' || !color.trim() || color === 'none') {
            throw new Error('explodeChildren cannot capture this GPU child: a solid backgroundColor is required.');
        }

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width));
        canvas.height = Math.max(1, Math.round(height));

        const context = canvas.getContext('2d');
        if (!context) {
            throw new Error('Could not create a 2D context for GPU-child explosion capture.');
        }

        const radiusValue = source.val('borderRadius');
        const radius = Math.min(Math.min(width, height) / 2, Math.max(0, parseFloat(radiusValue) || 0));
        const rotation = Number(source.val('rotate')) || 0;
        const opacity = source.val('isVisible') === false ? 0 : Number(source.val('opacity') ?? 1);

        context.save();
        context.globalAlpha = Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1;
        context.translate(width / 2, height / 2);
        context.rotate(rotation * Math.PI / 180);
        context.translate(-width / 2, -height / 2);
        context.beginPath();
        context.moveTo(radius, 0);
        context.lineTo(width - radius, 0);
        context.quadraticCurveTo(width, 0, width, radius);
        context.lineTo(width, height - radius);
        context.quadraticCurveTo(width, height, width - radius, height);
        context.lineTo(radius, height);
        context.quadraticCurveTo(0, height, 0, height - radius);
        context.lineTo(0, radius);
        context.quadraticCurveTo(0, 0, radius, 0);
        context.closePath();
        context.fillStyle = color;
        context.fill();
        context.restore();

        return { canvas };
    }

    static getSourceDimensions(source, element) {
        let width = Number(source?.getWidth?.());
        let height = Number(source?.getHeight?.());

        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
            const rect = element?.getBoundingClientRect?.();
            width = rect?.width;
            height = rect?.height;
        }

        return { width, height };
    }

    static getExplodeFragment(state, childIndex) {
        const index = childIndex - state.firstExplodeChild;

        if (index < 0 || index >= state.count) {
            return;
        }

        if (state.fragments) {
            return state.fragments[index];
        }

        // Support checkpoints created with the original uniform-grid format.
        const column = index % state.columns;
        const row = Math.floor(index / state.columns);
        const x = column * state.particleWidth;
        const y = row * state.particleHeight;

        return {
            index,
            x,
            y,
            width: Math.min(state.particleWidth, state.width - x),
            height: Math.min(state.particleHeight, state.height - y)
        };
    }
}

export { ParticleExplode };