
import { ColorUtil } from "./ColorUtil.js";
import { ParticleRenderer3D } from "./ParticleRenderer3D.js";
import { TUtil } from "./TUtil.js";
import { HtmlToCanvas } from "./HtmlToCanvas.js";

/**
 * It renders GPU-backed children using WebGPU.
 */
class ParticleRenderer {
    constructor(tmodel) {
        this.tmodel = tmodel;

        this.canvas = undefined;
        this.device = undefined;
        this.context = undefined;
        this.format = undefined;

        this.pipeline = undefined;
        this.bindGroup = undefined;

        this.particleBuffer = undefined;
        this.targetParticleBuffer = undefined;
        this.uniformBuffer = undefined;

        // Geometry-only GPU presentation for ordinary DOM-backed TModels.
        // Those models still use TargetExecutor/TargetManager/WAAPI.
        this.surfaceParticleBuffer = undefined;
        this.surfaceFragmentBuffer = undefined;
        this.surfaceParticleCount = 0;
        this.surfacePaintedElements = new Set();
        this.surfaceResizeObserved = new WeakSet();
        // One decoded source/GPU texture per URL. The shader's existing image
        // sampler is rebound per image surface; no separate GPU target program.
        this.imageTextureCache = new Map();
        this.ownsImageTextureCache = true;
        this.surfaceTextureEntries = [];
        
        this.explodeFragmentBuffer = undefined;
        this.explodeTexture = undefined;
        this.explodeSampler = undefined;
        this.explodeSourceCanvas = undefined;
        this.explodeTextureReady = false;

        this.transitionStep = 0;
        this.transitionActive = false;
        this.particleCount = 0;
        
        this.canvasLayer = undefined;
        
        // Canvas origin and viewport are in the owning TModel's local content space.
        this.canvasX = 0;
        this.canvasY = 0;
        this.canvasBounds = undefined;
        this.canvasSize = undefined;
        this.boundsDirty = true;
        this.currentParticleData = undefined;
        this.targetParticleData = undefined;

        this.initializationPromise = undefined;

        // Nested GPU scenes borrow the nearest compatible ancestor's device/pipeline.
        // One physical canvas is allocated per DOM stacking band, not per explosion.
        this.sharedGpuOwner = undefined;
        this.sharedGpuMembers = undefined;
        this.sharedGpuLayers = undefined;
        this.sharedGpuFrame = undefined;
    }

    // Independent canvases share only the device and immutable 2D pipelines.
    // Each renderer still owns its uniforms, vertex buffers and effect texture.
    static createDeviceGroup(retry) {
        const group = { clients: new Set(), pipelines: new Map(), retry };
        group.onPageHide = event => {
            const parked = this.closeDeviceGroup(group, { preserve: event.persisted });
            if (parked.length) {
                window.addEventListener('pageshow', () => this.resumeLayers(parked), { once: true });
            }
        };
        window.addEventListener('pagehide', group.onPageHide);
        return group;
    }

    static async openDevice(group) {
        try {
            const adapter = await navigator.gpu.requestAdapter();
            if (this.deviceGroup !== group) {
                return;
            }
            if (!adapter) {
                throw new Error('No WebGPU adapter available.');
            }

            const device = await adapter.requestDevice();
            if (this.deviceGroup !== group) {
                // The last effect may have been removed during requestDevice().
                device.destroy();
                return;
            }
            group.device = device;
            device.lost.then(info => {
                if (this.deviceGroup !== group) {
                    return;
                }
                // A newly requested device may itself arrive lost. Allow only
                // one replacement for the whole group, even with many canvases.
                if (info.reason === 'destroyed' || group.retry) {
                    this.failDevice(group, info);
                    return;
                }
                const parked = this.closeDeviceGroup(group, { preserve: true });
                this.resumeLayers(parked, true);
            });
            device.addEventListener?.('uncapturederror', event => {
                if (globalThis.GPUOutOfMemoryError && event.error instanceof globalThis.GPUOutOfMemoryError) {
                    this.failDevice(group, event.error);
                }
            });
            return device;
        } catch (error) {
            this.failDevice(group, error);
        }
    }

    static failDevice(group, reason) {
        // Ignore callbacks from a device we deliberately retired.
        if (this.deviceGroup !== group) {
            return;
        }
        TUtil.webGpuDeviceFailed = true;
        TUtil.webGpuAvailable = false;
        console.warn('TargetJS: WebGPU unavailable. New models will use DOM until reload.', reason);
        this.closeDeviceGroup(group, { failed: true });
    }

    static closeDeviceGroup(group, { preserve = false, failed = false } = {}) {
        const parked = [];
        if (this.deviceGroup !== group) {
            return parked;
        }
        // Invalidate the group before destroying a device or pending callbacks
        // could tear down the replacement. Never dispose the particle runtime.
        this.deviceGroup = undefined;
        window.removeEventListener('pagehide', group.onPageHide);
        for (const ref of group.clients) {
            const layer = ref.deref();
            if (!layer) {
                continue;
            }
            if (preserve) {
                // The layer supplies the scroll range. Keep its empty DOM
                // box in place while the device and canvas are replaced.
                const holder = layer.canvasLayer;
                if (holder) {
                    layer.canvas?.remove();
                    layer.canvasLayer = undefined;
                }
                parked.push({ layer, holder, source: layer.explodeSourceCanvas });
            }
            if (failed) {
                layer.stopPresentation();
            } else {
                layer.destroy();
            }
        }
        group.clients.clear();
        group.pipelines.clear();
        group.device?.destroy();
        return parked;
    }

    static resumeLayers(parked, retry = false) {
        for (const { layer, holder, source } of parked) {
            const model = layer.tmodel;
            if (model.particleRenderer !== layer || model.particleRuntime?.disposed) {
                holder?.remove();
                continue;
            }
            const replacement = new ParticleRenderer(model);
            model.particleRenderer = replacement;
            replacement.canvasLayer = holder;
            replacement.deviceRetry = retry;
            replacement.recovery = replacement.resumePresentation(source).catch(error => {
                if (!replacement.disposed) {
                    replacement.stopPresentation();
                    console.warn('TargetJS: could not restore GPU layer.', error);
                }
            });
        }
    }

    async resumePresentation(source) {
        // Let the old upload settle and install every new renderer before
        // nested scenes look up their shared owner.
        const model = this.tmodel;
        await model.particleSyncPromise;
        if (this.disposed || model.particleRenderer !== this || !model.hasDom()) {
            return;
        }
        if (source && !await this.setExplodeSource({ canvas: source })) {
            return;
        }
        if (!this.disposed && model.particleRenderer === this) {
            await model.onDomAvailable();
        }
    }

    joinDeviceGroup(group) {
        this.group = group;
        // The device must never keep detached pages alive.
        this.deviceClient = new WeakRef(this);
        group.clients.add(this.deviceClient);
    }

    releaseDevice() {
        const group = this.group;
        if (!group) {
            return;
        }
        group.clients.delete(this.deviceClient);
        this.group = this.deviceClient = undefined;
        if (ParticleRenderer.deviceGroup !== group) {
            return;
        }
        for (const ref of group.clients) {
            if (ref.deref()) {
                return;
            }
            group.clients.delete(ref);
        }
        ParticleRenderer.closeDeviceGroup(group);
    }

    stopPresentation() {
        if (this.disposed) {
            return;
        }
        this.failed = true;
        this.destroy();
        // The runtime can finish its logical targets without a canvas. In
        // particular, a failed capture must not prevent a later remove$$.
        this.releasePendingChildren();
    }

    releasePendingChildren() {
        const runtime = this.tmodel.particleRuntime;
        if (this.failed && runtime && !runtime.disposed && this.tmodel.particleRenderer === this) {
            runtime.markPendingRenderReady();
        }
    }

    async init() {
        if (this.disposed) {
            return false;
        }
        if (this.sharedGpuOwner && this.device && this.pipeline && this.bindGroup) {
            return true;
        }
        if (this.device && this.context && this.pipeline && this.bindGroup) {
            return this.mountCanvasLayer();
        }
        if (!this.tmodel.hasDom()) {
            return false;
        }
        if (!TUtil.webGpuAvailable || TUtil.webGpuDeviceFailed) {
            this.stopPresentation();
            return false;
        }
        this.initializationPromise ??= this.initializeWithSharedOwner().catch(error => {
            if (!this.disposed) {
                // Leave healthy canvases alone if only this layer failed.
                // Avoid a fresh failed allocation for every new effect.
                if (TUtil.webGpuAvailable) {
                    TUtil.webGpuDeviceFailed = true;
                    TUtil.webGpuAvailable = false;
                    console.warn('TargetJS: GPU layer initialization failed. New models will use DOM until reload.', error);
                }
                this.stopPresentation();
            }
        });
        await this.initializationPromise;
        return !!(!this.disposed && this.device && (this.context || this.sharedGpuOwner) && this.pipeline && this.bindGroup);
    }

    // This is a rendering-only connection. Each ParticleTModel retains its own
    // TargetManager/ParticleRuntime, particle buffers, explode texture and callbacks.
    findSharedGpuOwner() {
        const source = this.tmodel.$dom?.element;
        if (!source || this.tmodel.gpuSurfaceModels?.size) {
            return undefined;
        }

        let node = this.tmodel;
        while (node?.parent) {
            const parent = node.parent;
            const renderer = parent.particleRenderer;
            if (renderer && renderer !== this && parent.targets?.renderer === 'gpu') {
                const rootRenderer = renderer.sharedGpuOwner ?? renderer;
                return this.canShareWith(rootRenderer) ? rootRenderer : undefined;
            }
            node = parent;
        }
        return undefined;
    }

    canShareWith(owner) {
        const root = owner.tmodel.$dom?.element;
        const element = this.tmodel.$dom?.element;
        if (!root?.contains?.(element) || !owner.tmodel.hasDom?.()) {
            return false;
        }

        // DOM transforms, clipping and independent stacking contexts cannot be
        // flattened into a root canvas without changing their visual geometry.
        const unsupported = ['perspective', 'rotateX', 'rotateY', 'rotateZ', 'z', 'transformStyle', 'clipPath', 'maskImage',
            'filter', 'backdropFilter', 'mixBlendMode', 'transformOrigin'];
        if (unsupported.some(key => owner.tmodel.targets?.[key] !== undefined)) {
            return false;
        }

        let node = this.tmodel;
        while (node && node !== owner.tmodel) {
            if (unsupported.some(key => node.targets?.[key] !== undefined)) {
                return false;
            }
            if (node.targets?.rotate !== undefined || node.targets?.scale !== undefined || node.targets?.opacity !== undefined) {
                return false;
            }
            if (['hidden', 'clip', 'auto', 'scroll'].includes(node.val?.('overflow')) ||
                    ['hidden', 'clip', 'auto', 'scroll'].includes(node.val?.('overflowX')) ||
                    ['hidden', 'clip', 'auto', 'scroll'].includes(node.val?.('overflowY')) || node.managesOwnScroll?.()) {
                return false;
            }
            if (node !== this.tmodel && node.val?.('zIndex') !== undefined) {
                return false;
            }
            node = node.parent;
        }
        if (node !== owner.tmodel) {
            return false;
        }

        // Identical z-index DOM siblings require document-order handling. Keep
        // those cases on a separate canvas rather than guessing the ordering.
        const z = Number(this.tmodel.val?.('zIndex') ?? 0);
        const ownRoot = this.getDirectRootChildElement(root, element);
        const sharedRoots = new Set([...owner.sharedGpuMembers ?? []].map(member =>
            this.getDirectRootChildElement(root, member.tmodel.$dom?.element)));
        for (const sibling of root.children ?? []) {
            if (sibling === ownRoot || sharedRoots.has(sibling) || sibling === owner.canvasLayer ||
                    sibling.hasAttribute?.('data-targetjs-gpu-shared-layer') || sibling.hasAttribute?.('data-tj-slot')) {
                continue;
            }
            const computedZ = window.getComputedStyle?.(sibling)?.zIndex ?? sibling.style?.zIndex;
            const siblingZ = computedZ === 'auto' ? 0 : Number(computedZ);
            if (Number.isFinite(siblingZ) && Number.isFinite(z) && siblingZ === z) {
                return false;
            }
        }
        return true;
    }

    getDirectRootChildElement(root, element) {
        while (element?.parentElement && element.parentElement !== root) {
            element = element.parentElement;
        }
        return element;
    }

    async initializeWithSharedOwner() {
        const owner = this.findSharedGpuOwner();
        if (owner && await owner.init()) {
            if (this.disposed) {
                return;
            }
            if (owner.disposed || !owner.device || !owner.group) {
                this.stopPresentation();
                return;
            }
            this.joinDeviceGroup(owner.group);
            this.sharedGpuOwner = owner;
            this.device = owner.device;
            this.pipeline = owner.pipeline;
            this.format = owner.format;
            // Decoded image resources can be reused. Explosion textures remain
            // per-instance, preventing overlapping bursts from overwriting each other.
            this.imageTextureCache = owner.imageTextureCache;
            this.ownsImageTextureCache = false;
            this.createUniformBuffer();
            this.createExplodeResources();
            this.createBindGroup();
            owner.registerSharedGpuMember(this);
            return;
        }
        await this.initialize();
    }

    async initialize() {
        if (this.disposed) {
            return;
        }
        if (!TUtil.webGpuAvailable || TUtil.webGpuDeviceFailed) {
            this.stopPresentation();
            return;
        }

        const group = ParticleRenderer.deviceGroup ??= ParticleRenderer.createDeviceGroup(this.deviceRetry);
        this.joinDeviceGroup(group);
        const device = await (group.ready ??= ParticleRenderer.openDevice(group));
        if (this.disposed || !device || this.group !== group) {
            return;
        }
        if (!this.tmodel.hasDom()) {
            this.releaseDevice();
            this.initializationPromise = undefined;
            return;
        }
        this.device = device;
        this.createCanvas();
        this.context = this.canvas.getContext("webgpu");

        if (!this.context) {
            throw new Error("Unable to obtain a WebGPU canvas context.");
        }

        this.format = navigator.gpu.getPreferredCanvasFormat();

        this.resizeCanvas();

        this.context.configure({
            device: this.device,
            format: this.format,
            alphaMode: "premultiplied",
            usage:
                globalThis.GPUTextureUsage.RENDER_ATTACHMENT |
                globalThis.GPUTextureUsage.COPY_SRC
        });

        this.createUniformBuffer();
        this.createExplodeResources();
        this.pipeline = group.pipelines.get(this.format);
        if (this.pipeline) {
            this.createBindGroup();
        } else {
            this.createPipeline();
            group.pipelines.set(this.format, this.pipeline);
        }
    }

    createCanvas() {
        if (this.canvas) {
            this.mountCanvasLayer();
            return;
        }

        if (!this.canvasLayer) {
            this.canvasLayer = document.createElement("div");
            this.canvasLayer.setAttribute("data-targetjs-gpu-layer", "true");

            Object.assign(this.canvasLayer.style, {
                position: "absolute",
                left: "0px",
                top: "0px",
                width: "100%",
                height: "100%",
                pointerEvents: "none",
                zIndex: "0"
            });
        }

        this.canvas = document.createElement("canvas");
        this.canvas.setAttribute("data-targetjs-gpu-children", "true");

        this.canvas.captureBitmap = () => this.captureBitmap();

        Object.assign(this.canvas.style, {
            position: "absolute",
            left: "0px",
            top: "0px",
            width: "1px",
            height: "1px",
            display: "block",
            pointerEvents: "none"
        });

        this.canvasLayer.appendChild(this.canvas);
        this.onScroll = () => this.tmodel.requestParticleRender();

        if (!this.mountCanvasLayer()) {
            throw new Error("Unable to mount GPU child layer.");
        }
    }

    createUniformBuffer() {
        this.uniformBuffer = this.device.createBuffer({
            size: 32,
            usage: globalThis.GPUBufferUsage.UNIFORM | globalThis.GPUBufferUsage.COPY_DST
        });
    }
    
    createExplodeResources() {
        this.explodeSampler = this.device.createSampler({
            addressModeU: "clamp-to-edge",
            addressModeV: "clamp-to-edge",
            magFilter: "linear",
            minFilter: "linear"
        });

        this.explodeTexture = this.device.createTexture({
            size: { width: 1, height: 1 },
            format: "rgba8unorm",
            usage: globalThis.GPUTextureUsage.TEXTURE_BINDING | globalThis.GPUTextureUsage.COPY_DST
        });

        this.device.queue.writeTexture({ texture: this.explodeTexture },
            new Uint8Array([0, 0, 0, 0]), { bytesPerRow: 4 },
            { width: 1, height: 1 });

        this.explodeTextureReady = false;
    }

    createPipeline() {
        const shaderModule = this.device.createShaderModule({
            code: `
                struct Uniforms {
                    viewport: vec2f,
                    contentOffset: vec2f,
                    step: f32,
                    transitionActive: f32,
                    padding: vec2f,
                }

                @group(0) @binding(0)
                var<uniform> uniforms: Uniforms;
            
                @group(0) @binding(1)
                var explodeSampler: sampler;

                @group(0) @binding(2)
                var explodeTexture: texture_2d<f32>;

                struct VertexOutput {
                    @builtin(position) position: vec4f,
                    @location(0) localPosition: vec2f,
                    @location(1) backgroundColor: vec4f,
                    @location(2) size: vec2f,
                    @location(3) borderRadius: f32,
                    @location(4) sourceUv: vec2f,
                    @location(5) useImage: f32,
                    @location(6) opacity: f32,
                }
            
                fn getProgress(step: f32, steps: f32) -> f32 {
                    if (uniforms.transitionActive < 0.5) {
                        return 0.0;
                    }

                    if (steps < 0.0) {
                        return 0.0;
                    }

                    if (steps == 0.0) {
                        return 1.0;
                    }

                    return clamp(step / steps, 0.0, 1.0);
                }

                @vertex
                fn vertexMain(
                    @location(0) childPosition: vec2f,
                    @location(1) childSize: vec2f,
                    @location(2) childBackgroundColor: vec4f,
                    @location(3) childGeometry: vec2f,
                    @location(4) targetPosition: vec2f,
                    @location(5) targetSize: vec2f,
                    @location(6) targetBackgroundColor: vec4f,
                    @location(7) targetGeometry: vec2f,
                    @location(8) targetPositionSteps: vec2f,
                    @location(9) targetSizeSteps: vec2f,
                    @location(10) targetColorOpacitySteps: vec2f,
                    @location(11) targetGeometrySteps: vec2f,
                    @location(12) childScaleOpacity: vec2f,
                    @location(13) targetScaleOpacity: vec2f,
                    @location(14) targetScaleSteps: f32,
                    @location(15) explodeData: vec4f,
                    @builtin(vertex_index) vertexIndex: u32
                ) -> VertexOutput {
                    let corners = array<vec2f, 6>(
                        vec2f(-1.0, -1.0),
                        vec2f( 1.0, -1.0),
                        vec2f(-1.0,  1.0),
                        vec2f(-1.0,  1.0),
                        vec2f( 1.0, -1.0),
                        vec2f( 1.0,  1.0)
                    );

                    let xProgress = getProgress(uniforms.step, targetPositionSteps.x);
                    let yProgress = getProgress(uniforms.step, targetPositionSteps.y);
                    let widthProgress = getProgress(uniforms.step, targetSizeSteps.x);
                    let heightProgress = getProgress(uniforms.step, targetSizeSteps.y);
                    let backgroundColorProgress = getProgress(uniforms.step, targetColorOpacitySteps.x);
                    let opacityProgress = getProgress(uniforms.step, targetColorOpacitySteps.y);
                    let borderRadiusProgress = getProgress(uniforms.step, targetGeometrySteps.x);
                    let rotateProgress = getProgress(uniforms.step, targetGeometrySteps.y);
                    let scaleProgress = getProgress(uniforms.step, targetScaleSteps);
            
                    let position = vec2f(
                        mix(childPosition.x, targetPosition.x, xProgress),
                        mix(childPosition.y, targetPosition.y, yProgress)
                    );

                    let size = vec2f(
                        mix(childSize.x, targetSize.x, widthProgress),
                        mix(childSize.y, targetSize.y, heightProgress)
                    );

                    let backgroundColor = mix(childBackgroundColor, targetBackgroundColor, backgroundColorProgress);
                    let borderRadius = mix(childGeometry.x, targetGeometry.x, borderRadiusProgress);
                    let rotate = mix(childGeometry.y, targetGeometry.y, rotateProgress);
                    let scale = mix(childScaleOpacity.x, targetScaleOpacity.x, scaleProgress);
                    let opacity = mix(childScaleOpacity.y, targetScaleOpacity.y, opacityProgress);

                    let localPosition = corners[vertexIndex];
            
                    let useImage = explodeData.w >= 0.0;
                    let sourceV1 = select(-explodeData.w - 1.0, explodeData.w, useImage);
                    let localUv = localPosition * 0.5 + vec2f(0.5);
                    let sourceUv = mix(explodeData.xy, vec2f(explodeData.z, sourceV1), localUv);
            
                    let localPixelPosition = localPosition * size * 0.5 * scale;

                    let angle = rotate * 3.141592653589793 / 180.0;
                    let cosine = cos(angle);
                    let sine = sin(angle);

                    let rotatedPosition = vec2f(
                        localPixelPosition.x * cosine - localPixelPosition.y * sine,
                        localPixelPosition.x * sine + localPixelPosition.y * cosine
                    );

                    let elementCenter = position - uniforms.contentOffset + size * 0.5;
                    let pixelPosition = elementCenter + rotatedPosition;

                    let clipPosition = vec2f(
                        pixelPosition.x / uniforms.viewport.x * 2.0 - 1.0,
                        1.0 - pixelPosition.y / uniforms.viewport.y * 2.0
                    );

                    var output: VertexOutput;

                    output.position = vec4f(clipPosition, 0.0, 1.0);
                    output.localPosition = localPosition;
                    output.backgroundColor = backgroundColor;
                    output.size = size;
                    output.borderRadius = borderRadius;
                    output.opacity = opacity;
            
                    output.sourceUv = sourceUv;
                    output.useImage = select(0.0, 1.0, useImage);

                    return output;
                }

                @fragment
                fn fragmentMain(input: VertexOutput) -> @location(0) vec4f {
                    var color = input.backgroundColor;

                    if (input.useImage > 0.5) {
                        color = textureSampleLevel(explodeTexture, explodeSampler, input.sourceUv, 0.0);
                    }

                    let halfSize = max(input.size * 0.5, vec2f(0.0001));
                    let radius = clamp(input.borderRadius, 0.0, min(halfSize.x, halfSize.y));
                    let pixelPosition = input.localPosition * halfSize;
                    let q = abs(pixelPosition) - (halfSize - vec2f(radius));
                    let distance = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - radius;
                    let aa = max(fwidth(distance), 0.0001);
                    let roundedCoverage = 1.0 - smoothstep(-aa, aa, distance);
                    let coverage = select(1.0, roundedCoverage, radius > 0.0);

                    if (coverage <= 0.0) {
                        discard;
                    }

                    let alpha = color.a * input.opacity * coverage;

                    return vec4f(color.rgb * alpha, alpha);
                }
            `
        });

        this.pipeline = this.device.createRenderPipeline({
            layout: "auto",

            vertex: {
                module: shaderModule,
                entryPoint: "vertexMain",

                buffers: [
                    {
                        arrayStride: 84,
                        stepMode: "instance",

                        attributes: [
                            { shaderLocation: 0, offset: 0, format: "float32x2" },
                            { shaderLocation: 1, offset: 8, format: "float32x2" },
                            { shaderLocation: 2, offset: 16, format: "float32x4" },
                            { shaderLocation: 3, offset: 32, format: "float32x2" },
                            { shaderLocation: 12, offset: 72, format: "float32x2" }
                        ]
                    },
                    {
                        arrayStride: 84,
                        stepMode: "instance",

                        attributes: [
                            { shaderLocation: 4, offset: 0, format: "float32x2" },
                            { shaderLocation: 5, offset: 8, format: "float32x2" },
                            { shaderLocation: 6, offset: 16, format: "float32x4" },
                            { shaderLocation: 7, offset: 32, format: "float32x2" },
                            { shaderLocation: 8, offset: 40, format: "float32x2" },
                            { shaderLocation: 9, offset: 48, format: "float32x2" },
                            { shaderLocation: 10, offset: 56, format: "float32x2" },
                            { shaderLocation: 11, offset: 64, format: "float32x2" },
                            { shaderLocation: 13, offset: 72, format: "float32x2" },
                            { shaderLocation: 14, offset: 80, format: "float32" }
                        ]
                    },
                    {
                        arrayStride: 16,
                        stepMode: "instance",

                        attributes: [
                            { shaderLocation: 15, offset: 0, format: "float32x4" }
                        ]
                    }
                ]
            },

            fragment: {
                module: shaderModule,
                entryPoint: "fragmentMain",
                targets: [{
                    format: this.format,
                    blend: {
                        color: {
                            srcFactor: "one",
                            dstFactor: "one-minus-src-alpha",
                            operation: "add"
                        },
                        alpha: {
                            srcFactor: "one",
                            dstFactor: "one-minus-src-alpha",
                            operation: "add"
                        }
                    }
                }]            
            },
            primitive: {
                topology: "triangle-list"
            }
        });

        this.createBindGroup();
    }
    
    createBindGroup(texture = this.explodeTexture) {
        const bindGroup = this.device.createBindGroup({
            layout: this.pipeline.getBindGroupLayout(0),

            entries: [
                {
                    binding: 0,
                    resource: {
                        buffer: this.uniformBuffer
                    }
                },
                {
                    binding: 1,
                    resource: this.explodeSampler
                },
                {
                    binding: 2,
                    resource: texture.createView()
                }
            ]
        });
        if (texture === this.explodeTexture) {
            this.bindGroup = bindGroup;
        }
        return bindGroup;
    }

    static getBackgroundImageUrl(value) {
        return HtmlToCanvas.getBackgroundImageUrl(value);
    }

    // Load decoded DOM images into real GPU textures. A failed CORS/upload
    // falls back to DOM background painting, never a blank GPU rectangle.
    getImageTexture(url) {
        if (!url || !this.device) {
            return;
        }
        let entry = this.imageTextureCache.get(url);
        if (entry) {
            return entry;
        }
        entry = { url, status: 'loading' };
        this.imageTextureCache.set(url, entry);
        entry.promise = (async () => {
            if (typeof Image === 'undefined') {
                throw new Error('Image loading unavailable');
            }
            const image = new Image();
            image.crossOrigin = 'anonymous';
            image.src = url;
            await image.decode();
            if (!image.naturalWidth || !image.naturalHeight) {
                throw new Error('Empty GPU image');
            }
            if (this.disposed || this.imageTextureCache.get(url) !== entry) {
                return;
            }
            const texture = this.device.createTexture({
                size: { width: image.naturalWidth, height: image.naturalHeight },
                format: 'rgba8unorm',
                usage: globalThis.GPUTextureUsage.TEXTURE_BINDING |
                    globalThis.GPUTextureUsage.COPY_DST |
                    globalThis.GPUTextureUsage.RENDER_ATTACHMENT
            });
            try {
                this.device.queue.copyExternalImageToTexture(
                    { source: image }, { texture },
                    { width: image.naturalWidth, height: image.naturalHeight }
                );
                entry.texture = texture;
                entry.bindGroup = this.createBindGroup(texture);
                entry.image = image;
                entry.width = image.naturalWidth;
                entry.height = image.naturalHeight;
                entry.status = 'ready';
            } catch (error) {
                texture.destroy();
                throw error;
            }
        })().catch(error => {
            entry.status = 'error';
            entry.error = error;
        }).finally(() => {
            if (this.imageTextureCache.get(url) === entry) {
                this.tmodel.requestParticleRender?.();
            }
        });
        return entry;
    }

    static imageUv(entry, width, height, backgroundSize, backgroundPosition) {
        let u0 = 0, v0 = 0, u1 = 1, v1 = 1;
        if (backgroundSize === 'cover' && entry.width && entry.height && width && height) {
            const imageAspect = entry.width / entry.height;
            const targetAspect = width / height;
            const values = String(backgroundPosition || '0% 0%').trim().toLowerCase().split(/\s+/);
            const proportion = (value, defaultValue) => {
                if (!value) {
                    return defaultValue;
                }
                if (value === 'center') {
                    return .5;
                }
                if (value === 'right' || value === 'bottom') {
                    return 1;
                }
                if (value === 'left' || value === 'top') {
                    return 0;
                }
                return value.endsWith('%') ? Math.max(0, Math.min(1, parseFloat(value) / 100)) : defaultValue;
            };
            const px = proportion(values[0], 0);
            const py = proportion(values[1] ?? (values.length === 1 && values[0] === 'center' ? 'center' : undefined), 0);
            if (imageAspect > targetAspect) {
                const ratio = targetAspect / imageAspect;
                u0 = (1 - ratio) * px;
                u1 = u0 + ratio;
            } else {
                const ratio = imageAspect / targetAspect;
                v0 = (1 - ratio) * py;
                v1 = v0 + ratio;
            }
        }
        return { u0, v0, u1, v1 };
    }

    // Capture a GPU-painted TModel image at the same dimensions and cover crop
    // used by the shader. Returns a canvas for the existing explosion uploader.
    async captureTModelSurface(model, width, height) {
        const url = ParticleRenderer.getBackgroundImageUrl(model?.val?.('backgroundImage'));
        if (!url) {
            return;
        }
        const entry = this.getImageTexture(url);
        await entry?.promise;
        if (entry?.status !== 'ready') {
            return;
        }
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width));
        canvas.height = Math.max(1, Math.round(height));
        const context = canvas.getContext('2d');
        if (!context) {
            return;
        }
        const color = model.val('backgroundColor') ?? model.val('background');
        if (color) {
            context.fillStyle = color;
            context.fillRect(0, 0, canvas.width, canvas.height);
        }
        const uv = ParticleRenderer.imageUv(entry, width, height,
            model.val('backgroundSize') ?? 'auto', model.val('backgroundPosition'));
        context.drawImage(entry.image,
            uv.u0 * entry.width, uv.v0 * entry.height,
            (uv.u1 - uv.u0) * entry.width, (uv.v1 - uv.v0) * entry.height,
            0, 0, canvas.width, canvas.height);
        return { canvas };
    }
    
    createExplodeSourceCanvas(source) {
        const width = source?.width;
        const height = source?.height;

        if (!width || !height) {
            return;
        }

        const canvas = document.createElement("canvas");

        canvas.width = width;
        canvas.height = height;

        const context = canvas.getContext("2d");

        if (!context) {
            throw new Error("Could not create a 2D context for the explode source copy.");
        }

        context.drawImage(source, 0, 0, width, height);

        return canvas;
    }
    
    async setExplodeSource(capture) {
        const source = capture?.bitmap ?? capture?.canvas;

        if (!source) {
            return false;
        }

        const sourceCanvas = capture?.canvas ?? this.createExplodeSourceCanvas(source);

        if (!sourceCanvas) {
            return false;
        }

        // Keep the CPU copy if the device is lost during the first upload.
        this.explodeSourceCanvas = sourceCanvas;
        const initialized = await this.init();

        if (!initialized || this.disposed) {
            return false;
        }

        const width = sourceCanvas.width;
        const height = sourceCanvas.height;

        const texture = this.device.createTexture({
            size: { width, height },
            format: "rgba8unorm",
            usage: globalThis.GPUTextureUsage.TEXTURE_BINDING |
                globalThis.GPUTextureUsage.COPY_DST |
                globalThis.GPUTextureUsage.RENDER_ATTACHMENT
        });

        this.device.queue.copyExternalImageToTexture(
            { source: sourceCanvas },
            { texture },
            { width, height }
        );

        this.explodeTexture?.destroy();

        this.explodeTexture = texture;
        this.explodeTextureReady = true;

        this.updateExplodeFragmentBuffer(this.tmodel.childHandles);

        this.createBindGroup();

        this.render();

        return true;
    }
    
    captureExplodeSourceBitmap() {
        if (!this.explodeSourceCanvas) {
            return;
        }

        return createImageBitmap(this.explodeSourceCanvas);
    }

    // Both pipelines sample the original source rectangle, even after a
    // fragment moves. Solid and explicitly untextured particles use color.
    getExplodeImageFragment(child, index) {
        if (!this.explodeTextureReady || child.actualValues.image === false ||
                TUtil.isDefined(child.actualValues.backgroundColor)) {
            return;
        }
        return this.tmodel.getExplodeFragment(Number.isInteger(child.index) ? child.index : index);
    }

    writeExplodeUV(data, offset, fragment) {
        const { width, height } = this.tmodel.explodeChildrenState;
        data[offset] = fragment.x / width;
        data[offset + 1] = fragment.y / height;
        data[offset + 2] = (fragment.x + fragment.width) / width;
        data[offset + 3] = (fragment.y + fragment.height) / height;
    }

    createExplodeFragmentData(children) {
        const data = new Float32Array(children.length * 4);
        for (let index = 0; index < children.length; index++) {
            const fragment = this.getExplodeImageFragment(children[index], index);
            if (fragment) {
                this.writeExplodeUV(data, index * 4, fragment);
            } else {
                // The 2D shader uses a negative fourth component for solid fills.
                data[index * 4 + 3] = -1;
            }
        }
        return data;
    }

    updateExplodeFragmentBuffer(children) {
        const data = this.createExplodeFragmentData(children);

        this.explodeFragmentBuffer = this.uploadParticleBuffer(this.explodeFragmentBuffer, data);
    }

    toNumber(value, defaultValue = 0) {
        const number = typeof value === "string" ? parseFloat(value) : Number(value);

        return Number.isFinite(number) ? number : defaultValue;
    }

    getBackgroundColor(value) {
        if (!TUtil.isDefined(value)) {
            return [0, 0, 0, 0];
        }

        if (Array.isArray(value)) {
            return [
                this.toNumber(value[0], 0),
                this.toNumber(value[1], 0),
                this.toNumber(value[2], 0),
                this.toNumber(value[3], 0)
            ];
        }

        const color = ColorUtil.color2Integers(value);

        if (!color) {
            return [0, 0, 0, 0];
        }

        let alpha = this.toNumber(color[3], 1);

        if (alpha > 1) {
            alpha /= 255;
        }

        return [
            this.toNumber(color[0], 0) / 255,
            this.toNumber(color[1], 0) / 255,
            this.toNumber(color[2], 0) / 255,
            alpha
        ];
    }

    getTargetStep(steps, key) {
        if (!steps || !Object.prototype.hasOwnProperty.call(steps, key)) {
            return -1;
        }

        return Math.max(0, this.toNumber(steps[key], 0));
    }

    writeParticleData(particleData, offset, values, steps, x = values?.x, y = values?.y) {
        values ||= {};

        const backgroundColor = this.getBackgroundColor(values.backgroundColor);
        const opacity = values.isVisible === false ? 0 : Math.max(0, Math.min(1, this.toNumber(values.opacity, 1)));
        
        particleData[offset] = this.toNumber(x, 0);
        particleData[offset + 1] = this.toNumber(y, 0);
        particleData[offset + 2] = this.toNumber(values.width, 0);
        particleData[offset + 3] = this.toNumber(values.height, 0);

        particleData[offset + 4] = backgroundColor[0];
        particleData[offset + 5] = backgroundColor[1];
        particleData[offset + 6] = backgroundColor[2];
        particleData[offset + 7] = backgroundColor[3];

        particleData[offset + 8] = Math.max(0, this.toNumber(values.borderRadius, 0));
        particleData[offset + 9] = this.toNumber(values.rotate, 0);

        particleData[offset + 10] = this.getTargetStep(steps, "x");
        particleData[offset + 11] = this.getTargetStep(steps, "y");
        particleData[offset + 12] = this.getTargetStep(steps, "width");
        particleData[offset + 13] = this.getTargetStep(steps, "height");
        particleData[offset + 14] = this.getTargetStep(steps, "backgroundColor");
        particleData[offset + 15] = this.getTargetStep(steps, "opacity");
        particleData[offset + 16] = this.getTargetStep(steps, "borderRadius");
        particleData[offset + 17] = this.getTargetStep(steps, "rotate");

        particleData[offset + 18] = this.toNumber(values.scale, 1);
        particleData[offset + 19] = opacity;
        particleData[offset + 20] = this.getTargetStep(steps, "scale");
    }

    createChildData(children) {
        const particleData = new Float32Array(children.length * 21);

        for (let i = 0; i < children.length; i++) {
            const child = children[i];
            const values = child.actualValues;
            if (child.parent?.gpuOwner !== this.tmodel) {
                const { x, y } = this.getParticlePosition(child, values);
                this.writeParticleData(particleData, i * 21, values, undefined, x, y);
            } else {
                const composed = this.getComposedParticleValues(child, values);
                this.writeParticleData(particleData, i * 21, composed, undefined, composed.x, composed.y);
            }
        }

        return particleData;
    }

    createParticleData(values, targetSteps) {
        const particleData = new Float32Array(values.length * 21);
        const order = this.tmodel.getGpuDrawOrder?.() ?? values.map((_, i) => i);

        for (let drawIndex = 0; drawIndex < values.length; drawIndex++) {
            const runtimeIndex = order[drawIndex];
            const child = this.tmodel.childHandles[runtimeIndex];
            if (child.parent?.gpuOwner !== this.tmodel) {
                const raw = values[runtimeIndex];
                const { x, y } = this.getParticlePosition(child, raw);
                this.writeParticleData(particleData, drawIndex * 21, raw, targetSteps?.[runtimeIndex], x, y);
            } else {
                const composed = this.getComposedParticleValues(child, values[runtimeIndex]);
                this.writeParticleData(particleData, drawIndex * 21, composed,
                    targetSteps?.[runtimeIndex], composed.x, composed.y);
            }
        }

        return particleData;
    }

    // Real TModels keep their DOM nodes for text, native controls and events.
    // GPU paints rectangles and decoded image textures while DOM preserves
    // text, controls and layout. Upgrade Stage 3's CSS rule on hot reload too.
    static ensureSurfaceStyles() {
        if (typeof document === 'undefined') {
            return;
        }
        let style = document.getElementById('targetjs-gpu-tmodel-surface-style');
        if (!style) {
            style = document.createElement('style');
            style.id = 'targetjs-gpu-tmodel-surface-style';
            (document.head || document.documentElement).appendChild(style);
        }
        const wanted = '[data-targetjs-gpu-surface="1"] { background-color: transparent !important; }' +
            '[data-targetjs-gpu-image="1"] { background-image: none !important; }';
        if (style.textContent !== wanted) {
            style.textContent = wanted;
        }
    }

    observeTModelSurfaces() {
        const root = this.tmodel.$dom?.element;
        if (!root || !this.tmodel.gpuSurfaceModels?.size || this.surfaceObserverRoot === root) {
            return;
        }
        this.surfaceMutationObserver?.disconnect();
        this.surfaceResizeObserver?.disconnect();
        if (this.surfaceObserverRoot && this.surfaceScrollListener) {
            this.surfaceObserverRoot.removeEventListener('scroll', this.surfaceScrollListener, true);
        }
        this.surfaceObserverRoot = root;
        this.surfaceResizeObserved = new WeakSet();
        this.surfaceScrollListener = () => this.tmodel.requestParticleRender();
        // Scroll events don't bubble, but capture handles nested scroll containers.
        root.addEventListener('scroll', this.surfaceScrollListener, { capture: true, passive: true });

        if (typeof MutationObserver !== 'undefined') {
            this.surfaceMutationObserver = new MutationObserver(mutations => {
                if (mutations.some(m => !this.canvasLayer?.contains(m.target) &&
                        !m.target.closest?.('[data-targetjs-gpu-shared-layer]'))) {
                    this.tmodel.requestParticleRender();
                }
            });
            this.surfaceMutationObserver.observe(root, {
                subtree: true, childList: true, attributes: true,
                attributeFilter: ['style', 'class', 'hidden']
            });
        }
        if (typeof ResizeObserver !== 'undefined') {
            this.surfaceResizeObserver = new ResizeObserver(() =>
                this.tmodel.requestParticleRender());
            this.surfaceResizeObserver.observe(root);
            this.surfaceResizeObserved.add(root);
        }
    }

    syncTModelSurfaces() {
        const models = this.tmodel.gpuSurfaceModels;
        if (!models?.size || !this.canvas || !this.device) {
            this.surfaceParticleCount = 0;
            this.surfaceTextureEntries = [];
            return;
        }
        ParticleRenderer.ensureSurfaceStyles();
        this.observeTModelSurfaces();

        const canvasRect = this.canvas.getBoundingClientRect();
        const parts = [];
        const currentlyPainted = new Set();
        for (const model of [...models]) {
            if (model.exists?.() === false) {
                this.tmodel.unregisterTModelSurface(model);
                continue;
            }
            const element = model.$dom?.element;
            if (!element?.isConnected || !element.getBoundingClientRect) {
                continue;
            }
            const backgroundColor = model.val('backgroundColor') ?? model.val('background');
            const image = model.val('backgroundImage');
            const imageUrl = ParticleRenderer.getBackgroundImageUrl(image);
            const imageSize = model.val('backgroundSize') ?? 'auto';
            const imagePosition = model.val('backgroundPosition');
            // Keep native DOM painting for unsupported CSS gradients, layered
            // images, repeats, and images still being loaded.
            const backgroundIsSolid = typeof backgroundColor === 'string' &&
                backgroundColor !== '' && backgroundColor !== 'transparent' &&
                !backgroundColor.includes('gradient(') &&
                !backgroundColor.includes('url(');
            const supportedImage = imageUrl && (imageSize === 'cover' ||
                imageSize === '100% 100%');
            const texture = supportedImage ? this.getImageTexture(imageUrl) : undefined;
            const drawImage = supportedImage && texture?.status === 'ready';
            if ((!backgroundIsSolid && !drawImage) ||
                    (image && image !== 'none' && !drawImage)) {
                continue;
            }
            const rect = element.getBoundingClientRect();
            if (!(rect.width > 0 && rect.height > 0)) {
                continue;
            }
            const style = window.getComputedStyle?.(element);
            let opacity = Math.max(0, Math.min(1,
                this.toNumber(style?.opacity, model.val('opacity') ?? 1)));
            // The GPU surface is painted on the owner's canvas, so it doesn't
            // automatically inherit opacity from intermediate DOM containers.
            const gpuRoot = this.tmodel.$dom?.element;
            for (let ancestor = element.parentElement;
                    ancestor && ancestor !== gpuRoot;
                    ancestor = ancestor.parentElement) {
                opacity *= Math.max(0, Math.min(1,
                    this.toNumber(window.getComputedStyle?.(ancestor)?.opacity, 1)));
            }
            const baseWidth = Number(model.getWidth?.()) || rect.width;
            const baseHeight = Number(model.getHeight?.()) || rect.height;
            const scaleX = rect.width / baseWidth;
            const scaleY = rect.height / baseHeight;
            const radius = this.toNumber(model.val('borderRadius'), 0) *
                Math.min(Math.abs(scaleX), Math.abs(scaleY));
            parts.push({
                texture: drawImage ? texture : undefined,
                uv: drawImage ? ParticleRenderer.imageUv(texture, rect.width, rect.height,
                    imageSize, imagePosition) : undefined,
                x: rect.left - canvasRect.left + this.canvasX,
                y: rect.top - canvasRect.top + this.canvasY,
                width: rect.width,
                height: rect.height,
                borderRadius: radius,
                backgroundColor,
                opacity,
                scale: 1,
                rotate: 0
            });
            currentlyPainted.add(element);
            if (element.getAttribute('data-targetjs-gpu-surface') !== '1') {
                element.setAttribute('data-targetjs-gpu-surface', '1');
            }
            if (drawImage) {
                element.setAttribute('data-targetjs-gpu-image', '1');
            } else {
                element.removeAttribute?.('data-targetjs-gpu-image');
            }
            if (this.surfaceResizeObserver && !this.surfaceResizeObserved.has(element)) {
                this.surfaceResizeObserver.observe(element);
                this.surfaceResizeObserved.add(element);
            }
        }
        for (const element of this.surfacePaintedElements) {
            if (!currentlyPainted.has(element)) {
                element.removeAttribute?.('data-targetjs-gpu-surface');
                element.removeAttribute?.('data-targetjs-gpu-image');
            }
        }
        this.surfacePaintedElements = currentlyPainted;
        this.surfaceParticleCount = parts.length;
        this.surfaceTextureEntries = parts.map(p => p.texture);
        const data = new Float32Array(parts.length * 21);
        for (let i = 0; i < parts.length; i++) {
            const v = parts[i];
            this.writeParticleData(data, i * 21, v, undefined, v.x, v.y);
        }
        this.surfaceParticleBuffer = this.uploadParticleBuffer(this.surfaceParticleBuffer, data);
        const fragments = new Float32Array(parts.length * 4);
        for (let i = 0; i < parts.length; i++) {
            const uv = parts[i].uv;
            fragments[i * 4] = uv?.u0 ?? 0;
            fragments[i * 4 + 1] = uv?.v0 ?? 0;
            fragments[i * 4 + 2] = uv?.u1 ?? 0;
            // Positive fourth coordinate signals textured draw to WGSL.
            fragments[i * 4 + 3] = uv?.v1 ?? -1;
        }
        this.surfaceFragmentBuffer = this.uploadParticleBuffer(this.surfaceFragmentBuffer, fragments);
    }

    uploadParticleBuffer(buffer, particleData) {
        if (!particleData.length) {
            buffer?.destroy();
            return undefined;
        }

        if (!buffer || buffer.size !== particleData.byteLength) {
            buffer?.destroy();

            buffer = this.device.createBuffer({
                size: particleData.byteLength,
                usage: globalThis.GPUBufferUsage.VERTEX | globalThis.GPUBufferUsage.COPY_DST
            });
        }

        this.device.queue.writeBuffer(buffer, 0, particleData);

        return buffer;
    }

    async setParticles(children) {
        children = Array.isArray(children) ? children : [children];
        if (children === this.tmodel.childHandles ||
            (children.length === this.tmodel.childHandles.length &&
                children.every((child, index) => child === this.tmodel.childHandles[index]))) {
            children = this.tmodel.getGpuDrawOrder().map(index => this.tmodel.childHandles[index]);
        }

        const initialized = await this.init();

        if (!initialized || this.disposed) {
            this.releasePendingChildren();
            return false;
        }

        const particleData = this.createChildData(children);
        
        this.updateExplodeFragmentBuffer(children);
        
        this.particleCount = children.length;
        this.currentParticleData = particleData;
        this.targetParticleData = particleData;
        this.particleBuffer = this.uploadParticleBuffer(this.particleBuffer, particleData);
        this.targetParticleBuffer = this.uploadParticleBuffer(this.targetParticleBuffer, particleData);

        this.transitionStep = 0;
        this.transitionActive = false;
        this.boundsDirty = true;

        this.render();

        return true;
    }

    async updateParticles(children) {
        if (this.disposed) {
            return false;
        }
        children = Array.isArray(children) ? children : [children];
        if (children === this.tmodel.childHandles ||
            (children.length === this.tmodel.childHandles.length &&
                children.every((child, index) => child === this.tmodel.childHandles[index]))) {
            children = this.tmodel.getGpuDrawOrder().map(index => this.tmodel.childHandles[index]);
        }

        const initialized = await this.init();

        if (!initialized || this.disposed) {
            return false;
        }

        const particleData = this.createChildData(children);
        
        this.updateExplodeFragmentBuffer(children);
        
        this.particleCount = children.length;
        this.currentParticleData = particleData;
        this.particleBuffer = this.uploadParticleBuffer(this.particleBuffer, particleData);

        if (!children.length || !this.transitionActive) {
            this.targetParticleData = particleData;
            this.targetParticleBuffer = this.uploadParticleBuffer(this.targetParticleBuffer, particleData);
        }

        if (!children.length) {
            this.transitionStep = 0;
            this.transitionActive = false;
        }
        
        this.boundsDirty = true;
        this.render();

        return true;
    }

    async setTargetParticles(values, steps, generation = this.tmodel.childGeneration) {
        values = Array.isArray(values) ? values : [values];

        const initialized = await this.init();

        if (!initialized || this.disposed || generation !== this.tmodel.childGeneration) {
            return false;
        }

        const currentChildren = this.tmodel.childHandles;

        if (values.length !== currentChildren.length) {
            return false;
        }

        if (this.particleCount !== currentChildren.length || !this.particleBuffer) {
            const orderedCurrent = this.tmodel.getGpuDrawOrder().map(index => currentChildren[index]);
            const currentParticleData = this.createChildData(orderedCurrent);

            this.particleCount = currentChildren.length;
            this.currentParticleData = currentParticleData;
            this.particleBuffer = this.uploadParticleBuffer(this.particleBuffer, currentParticleData);
        }

        const particleData = this.createParticleData(values, steps);

        this.targetParticleData = particleData;
        this.targetParticleBuffer = this.uploadParticleBuffer(this.targetParticleBuffer, particleData);

        this.transitionStep = 0;
        this.transitionActive = true;
        this.boundsDirty = true;

        this.render();

        return true;
    }

    setTransitionStep(step) {
        step = Math.max(0, this.toNumber(step, 0));

        if (step === this.transitionStep) {
            return;
        }

        this.transitionStep = step;
        this.render();
    }

    getRenderWidth() {
        return Math.max(1, Number(this.tmodel.getWidth()) || 1);
    }

    getRenderHeight() {
        return Math.max(1, Number(this.tmodel.getHeight()) || 1);
    }

    // A canvas inside a clipped container already has a fixed visible area.
    // Expanding/repositioning it as GPU particles move outside that area is
    // unnecessary and can make the entire particle scene appear to shift.
    // Explosions usually escape the source rectangle. An explicit clip
    // on a dedicated effects layer keeps the backing texture a fixed size.
    hasFixedCanvasViewport() {
        if (this.externalCanvasHost) {
            return this.tmodel.val?.('overflow') === 'clip';
        }

        const overflow = this.tmodel.val?.('overflow');
        const mode = this.tmodel.getContainerOverflowMode?.();

        return overflow === 'hidden' || overflow === 'clip' ||
            mode === 'hidden' || mode === 'clip';
    }

    getParticleBounds() {
        const modelWidth = this.getRenderWidth();
        const modelHeight = this.getRenderHeight();
        const viewport = this.tmodel.managesOwnScroll();
        const fixedViewport = viewport || this.hasFixedCanvasViewport();
        const bounds = this.canvasBounds;

        if (!this.boundsDirty && bounds?.modelWidth === modelWidth &&
                bounds?.modelHeight === modelHeight && bounds?.viewport === viewport &&
                bounds?.fixedViewport === fixedViewport) {
            return bounds;
        }

        const calculated = fixedViewport
            ? { x: 0, y: 0, width: modelWidth, height: modelHeight }
            : this.calculateParticleBounds();

        this.canvasBounds = { ...calculated, modelWidth, modelHeight, viewport, fixedViewport };
        this.boundsDirty = false;

        return this.canvasBounds;
    }
    
    calculateParticleBounds() {
        let left = 0;
        let top = 0;
        let right = this.getRenderWidth();
        let bottom = this.getRenderHeight();
        const current = this.currentParticleData;
        const target = this.targetParticleData ?? current;
        const stride = 21;
        const count = Math.min(this.particleCount, (current?.length ?? 0) / stride);
        for (let i = 0; i < count; i++) {
            const j = i * stride;
            const a = current;
            const b = target && target.length >= j + stride ? target : current;

            const width = Math.max(Math.abs(a[j + 2]), Math.abs(b[j + 2]));
            const height = Math.max(Math.abs(a[j + 3]), Math.abs(b[j + 3]));
            const scale = Math.max(Math.abs(a[j + 18]), Math.abs(b[j + 18]));
            const angleA = a[j + 9];
            const angleB = b[j + 9];
            let halfX;
            let halfY;

            if (angleA === angleB) {
                // A fixed rotation has a tight axis-aligned bounding box.
                // The old circumscribed circle made even unrotated cards
                // extend beyond their actual edges, causing horizontal scroll.
                const radians = angleA * Math.PI / 180;
                const cos = Math.abs(Math.cos(radians));
                const sin = Math.abs(Math.sin(radians));
                // Avoid roundoff at axis-aligned angles (e.g. 90deg).
                const c = cos < 1e-10 ? 0 : cos > 1 - 1e-10 ? 1 : cos;
                const s = sin < 1e-10 ? 0 : sin > 1 - 1e-10 ? 1 : sin;
                halfX = (width * c + height * s) * scale * 0.5;
                halfY = (width * s + height * c) * scale * 0.5;
            } else {
                // Rotation transitions can pass through wider intermediate
                // orientations, so retain the conservative circular bound.
                const radius = Math.hypot(width, height) * scale * 0.5;
                halfX = radius;
                halfY = radius;
            }

            const centerXA = a[j] + a[j + 2] * 0.5;
            const centerXB = b[j] + b[j + 2] * 0.5;
            const centerYA = a[j + 1] + a[j + 3] * 0.5;
            const centerYB = b[j + 1] + b[j + 3] * 0.5;

            left = Math.min(left, Math.min(centerXA, centerXB) - halfX);
            right = Math.max(right, Math.max(centerXA, centerXB) + halfX);
            top = Math.min(top, Math.min(centerYA, centerYB) - halfY);
            bottom = Math.max(bottom, Math.max(centerYA, centerYB) + halfY);
        }

        const x = Math.floor(left);
        const y = Math.floor(top);

        return {
            x,
            y,
            width: Math.max(1, Math.ceil(right) - x),
            height: Math.max(1, Math.ceil(bottom) - y)
        };
    }

    updateCanvasLayerWidthHeight() {
        if (!this.canvasLayer) {
            return;
        }

        const viewport = this.getParticleBounds().viewport;
        const modelWidth = this.getRenderWidth();
        const modelHeight = this.getRenderHeight();

        const width = viewport ? Math.max(modelWidth, Number(this.tmodel.getContentWidth()) || 0) : modelWidth;
        const height = viewport ? Math.max(modelHeight, Number(this.tmodel.getContentHeight()) || 0) : modelHeight;

        if (this.canvasLayer.style.width !== `${width}px`) {
            this.canvasLayer.style.width = `${width}px`;
        }

        if (this.canvasLayer.style.height !== `${height}px`) {
            this.canvasLayer.style.height = `${height}px`;
        }
    }

    resizeCanvas() {
        if (!this.canvas || !this.device) {
            return false;
        }

        const bounds = this.getParticleBounds();
        const { width, height, modelWidth, modelHeight } = bounds;
        const devicePixelRatio = window.devicePixelRatio || 1;
        const maxDimension = this.device.limits?.maxTextureDimension2D || 8192;

        const pixelRatio = Math.min(devicePixelRatio, maxDimension / width, maxDimension / height);

        const pixelWidth = Math.max(1, Math.round(width * pixelRatio));
        const pixelHeight = Math.max(1, Math.round(height * pixelRatio));

        const previous = this.canvasSize;

        if (previous && previous.width === width && previous.height === height &&
            previous.pixelWidth === pixelWidth && previous.pixelHeight === pixelHeight &&
            previous.modelWidth === modelWidth && previous.modelHeight === modelHeight) {
            return false;
        }

        if (!previous || previous.width !== width) {
            this.canvas.style.width = `${width}px`;
        }

        if (!previous || previous.height !== height) {
            this.canvas.style.height = `${height}px`;
        }

        if (this.canvas.width !== pixelWidth) {
            this.canvas.width = pixelWidth;
        }

        if (this.canvas.height !== pixelHeight) {
            this.canvas.height = pixelHeight;
        }

        if (!previous || previous.modelWidth !== modelWidth || previous.modelHeight !== modelHeight) {
            this.updateCanvasLayerWidthHeight();
        }

        this.canvasSize = {
            width,
            height,
            pixelWidth,
            pixelHeight,
            modelWidth,
            modelHeight
        };

        return true;
    }

    repositionCanvas() {
        if (!this.canvas || !this.canvasLayer || !this.tmodel.hasDom()) {
            return false;
        }

        const bounds = this.getParticleBounds();
        const scrollLeft = Number(this.tmodel.$dom?.getScrollLeft() ?? this.tmodel.getScrollLeft() ?? 0) || 0;
        const scrollTop = Number(this.tmodel.$dom?.getScrollTop() ?? this.tmodel.getScrollTop() ?? 0) || 0;

        // Canvas origin in the scroller's content coordinates.
        const contentX = bounds.x + (this.tmodel.managesOwnScroll() ? scrollLeft : 0);
        const contentY = bounds.y + (this.tmodel.managesOwnScroll() ? scrollTop : 0);

        // Internally mounted canvases scroll with their DOM parent.
        // External canvases do not, so their CSS position remains fixed.
        const x = this.tmodel.managesOwnScroll() && !this.externalCanvasHost ? contentX : bounds.x;

        const y = this.tmodel.managesOwnScroll() && !this.externalCanvasHost ? contentY : bounds.y;

        const nextX = this.tmodel.managesOwnScroll() ? contentX : bounds.x + (this.externalCanvasHost ? scrollLeft : 0);

        const nextY = this.tmodel.managesOwnScroll() ? contentY : bounds.y + (this.externalCanvasHost ? scrollTop : 0);

        let changed = nextX !== this.canvasX || nextY !== this.canvasY;

        this.canvasX = nextX;
        this.canvasY = nextY;

        const left = `${x}px`;
        const top = `${y}px`;

        if (this.canvas.style.left !== left) {
            this.canvas.style.left = left;
            changed = true;
        }

        if (this.canvas.style.top !== top) {
            this.canvas.style.top = top;
            changed = true;
        }

        if (this.canvas.style.transform !== "none") {
            this.canvas.style.transform = "none";
            changed = true;
        }

        return changed;
    }
    
    // A logical group uses CSS-style transform origins in its own local space.
    // Accept percentages and pixel coordinates, including "120px 80px".
    getGpuGroupTransformOrigin(group, width, height) {
        const raw = group.val('transformOrigin');
        if (raw === undefined || raw === null || raw === '') {
            return [width / 2, height / 2];
        }

        const tokens = Array.isArray(raw) ? raw : String(raw).trim().split(/\s+/);
        const parse = (token, size, fallback) => {
            if (token === null) {
                return fallback;
            }
            if (token === 'center') {
                return size / 2;
            }
            if (token === 'left' || token === 'top') {
                return 0;
            }
            if (token === 'right' || token === 'bottom') {
                return size;
            }
            const number = parseFloat(token);
            if (!Number.isFinite(number)) {
                return fallback;
            }
            return typeof token === 'string' && token.trim().endsWith('%')
                ? size * number / 100 : number;
        };

        if (tokens.length === 1 && (tokens[0] === 'top' || tokens[0] === 'bottom')) {
            return [width / 2, parse(tokens[0], height, height / 2)];
        }
        if ((tokens[0] === 'top' || tokens[0] === 'bottom') && (tokens[1] === 'left' || tokens[1] === 'right')) {
            return [parse(tokens[1], width, width / 2),
                parse(tokens[0], height, height / 2)];
        }
        return [parse(tokens[0], width, width / 2),
            parse(tokens[1], height, height / 2)];
    }

    // Resolve parent-local GPU positions without allocating a canvas per group.
    // The flat childHandles order is the paint/layer order.
    getComposedParticleValues(child, values = child?.actualValues) {
        if (!child) {
            return {};
        }
        values ||= {};
        const width = Number(values.width ?? child.getWidth()) || 0;
        const height = Number(values.height ?? child.getHeight()) || 0;
        // GPU hierarchy positions are local target values, not Viewport layout x/y.
        // getX()/getY() and transformOrigin must use the same coordinate space.
        let centerX = (Number(values.x ?? child.x) || 0) + width / 2;
        let centerY = (Number(values.y ?? child.y) || 0) + height / 2;
        let rotate = Number(values.rotate ?? 0) || 0;
        let scale = Number(values.scale ?? 1) || 1;
        let opacity = Number(values.opacity ?? 1);
        let visible = values.isVisible !== false;
        let parent = child.parent;

        while (parent?.gpuOwner === this.tmodel) {
            const groupWidth = Number(parent.getWidth()) || 0;
            const groupHeight = Number(parent.getHeight()) || 0;
            const pScale = Number(parent.val('scale') ?? 1);
            const pRotate = Number(parent.val('rotate') ?? 0) || 0;
            const [originX, originY] = this.getGpuGroupTransformOrigin(parent, groupWidth, groupHeight);
            const angle = pRotate * Math.PI / 180;
            const dx = (centerX - originX) * pScale;
            const dy = (centerY - originY) * pScale;
            centerX = (Number(parent.getX()) || 0) + originX +
                dx * Math.cos(angle) - dy * Math.sin(angle);
            centerY = (Number(parent.getY()) || 0) + originY +
                dx * Math.sin(angle) + dy * Math.cos(angle);
            rotate += pRotate;
            scale *= pScale;
            opacity *= Number(parent.val('opacity') ?? 1);
            visible = visible && parent.val('isVisible') !== false;
            parent = parent.parent;
        }

        return { ...values, x: centerX - width / 2, y: centerY - height / 2,
            rotate, scale, opacity, isVisible: visible };
    }

    getParticlePosition(child, values = child?.actualValues) {
        if (child?.parent?.gpuOwner !== this.tmodel) {
            return {
                x: child.allTargetMap.x ? values.x : child.x,
                y: child.allTargetMap.y ? values.y : child.y
            };
        }
        const composed = this.getComposedParticleValues(child, values);
        return { x: composed.x, y: composed.y };
    }

    // One GPU device and pipeline; independent children submit their draw data
    // into the owner's canvas layers without creating their own GPU contexts.
    registerSharedGpuMember(member) {
        (this.sharedGpuMembers ??= new Set()).add(member);
        this.requestSharedGpuFrame();
    }

    unregisterSharedGpuMember(member) {
        if (!this.sharedGpuMembers?.delete(member)) {
            return;
        }
        member.sharedGpuOwner = undefined;
        member.canvas = undefined;
        for (const [key, layer] of this.sharedGpuLayers ?? []) {
            layer.members.delete(member);
            if (!layer.members.size) {
                layer.context?.unconfigure();
                layer.holder?.remove();
                this.sharedGpuLayers.delete(key);
            }
        }
        this.requestSharedGpuFrame();
    }

    requestSharedGpuFrame() {
        if (this.sharedGpuFrame !== undefined || !this.device || !this.context) {
            return;
        }
        this.sharedGpuFrame = requestAnimationFrame(() => {
            this.sharedGpuFrame = undefined;
            if (this.device && this.context) {
                this.render();
            }
        });
    }

    getSharedGpuStackingBand(member) {
        const root = this.tmodel.$dom?.element;
        const z = Number(member.tmodel.val?.('zIndex') ?? 0);
        const siblings = new Set([...this.sharedGpuMembers].map(item => item.getDirectRootChildElement(root, item.tmodel.$dom?.element)));
        let below = -Infinity;
        let above = Infinity;
        for (const sibling of root.children ?? []) {
            if (siblings.has(sibling) || sibling === this.canvasLayer || sibling.hasAttribute?.('data-targetjs-gpu-shared-layer') ||
                    sibling.hasAttribute?.('data-tj-slot')) {
                continue;
            }
            const computedZ = window.getComputedStyle?.(sibling)?.zIndex ?? sibling.style?.zIndex;
            const siblingZ = computedZ === 'auto' ? 0 : Number(computedZ);
            if (!Number.isFinite(siblingZ)) {
                continue;
            }
            if (siblingZ < z) {
                below = Math.max(below, siblingZ);
            } else if (siblingZ > z) {
                above = Math.min(above, siblingZ);
            }
        }
        // The root canvas is the bottom GPU band. Use it whenever no DOM
        // stacking boundary separates this child from that canvas.
        if (below < 0 && z >= 0 && (above === Infinity || z < above)) {
            return { key: 'base', zIndex: 0 };
        }
        return { key: `${below}:${above}`, zIndex: Number.isFinite(z) ? z : 1 };
    }

    createSharedGpuLayer(key, zIndex) {
        const root = this.tmodel.$dom.element;
        const holder = document.createElement('div');
        const canvas = document.createElement('canvas');
        holder.setAttribute('data-targetjs-gpu-shared-layer', key);
        canvas.setAttribute('data-targetjs-gpu-children', 'true');
        Object.assign(holder.style, {
            position: 'absolute', left: '0px', top: '0px', width: '100%', height: '100%', pointerEvents: 'none', zIndex: String(zIndex)
        });
        Object.assign(canvas.style, { position: 'absolute', left: '0px', top: '0px', pointerEvents: 'none', display: 'block' });
        holder.appendChild(canvas);
        root.appendChild(holder);
        const context = canvas.getContext('webgpu');
        if (!context) {
            holder.remove();
            throw new Error('Unable to obtain shared WebGPU layer context.');
        }
        context.configure({
            device: this.device, format: this.format, alphaMode: 'premultiplied',
            usage: globalThis.GPUTextureUsage.RENDER_ATTACHMENT | globalThis.GPUTextureUsage.COPY_SRC
        });
        return { holder, canvas, context, zIndex, members: new Set() };
    }

    syncSharedGpuLayers() {
        const layers = this.sharedGpuLayers ??= new Map();
        const groups = new Map();
        for (const member of this.sharedGpuMembers ?? []) {
            if (member.tmodel.exists?.() === false || member.tmodel.$dom?.element?.isConnected === false) {
                this.unregisterSharedGpuMember(member);
                continue;
            }
            if (!member.device || !member.particleCount || !member.tmodel.hasDom?.()) {
                continue;
            }
            const band = this.getSharedGpuStackingBand(member);
            if (!groups.has(band.key)) {
                groups.set(band.key, { zIndex: band.zIndex, members: [] });
            }
            groups.get(band.key).members.push(member);
        }
        for (const [key, layer] of layers) {
            if (!groups.has(key)) {
                layer.context?.unconfigure();
                layer.holder.remove();
                layers.delete(key);
            }
        }
        for (const [key, group] of groups) {
            if (key === 'base') {
                continue;
            }
            let layer = layers.get(key);
            if (!layer) {
                layer = this.createSharedGpuLayer(key, group.zIndex);
                layers.set(key, layer);
            }
            layer.zIndex = group.zIndex;
            layer.holder.style.zIndex = String(group.zIndex);
            layer.members = new Set(group.members);
            if (layer.canvas.width !== this.canvas.width) {
                layer.canvas.width = this.canvas.width;
            }
            if (layer.canvas.height !== this.canvas.height) {
                layer.canvas.height = this.canvas.height;
            }
            layer.canvas.style.width = this.canvas.style.width;
            layer.canvas.style.height = this.canvas.style.height;
            layer.canvas.style.left = this.canvas.style.left;
            layer.canvas.style.top = this.canvas.style.top;
            for (const member of group.members) {
                member.canvas = layer.canvas;
            }
        }
        return groups;
    }

    drawSharedGpuMember(pass, member, canvas) {
        const element = member.tmodel.$dom?.element;
        if (!element?.isConnected) {
            return;
        }
        const rect = element.getBoundingClientRect();
        const canvasRect = canvas.getBoundingClientRect();
        const width = Number(this.canvasSize?.width) || canvasRect.width;
        const height = Number(this.canvasSize?.height) || canvasRect.height;
        const x = rect.left - canvasRect.left;
        const y = rect.top - canvasRect.top;
        member.drawIntoRenderPass(pass, { width, height, contentOffsetX: -x, contentOffsetY: -y });
    }

    renderSharedGpuScene() {
        const groups = this.syncSharedGpuLayers();
        const encoder = this.device.createCommandEncoder();
        const view = this.context.getCurrentTexture().createView();
        const baseMembers = groups.get('base')?.members ?? [];
        const hasNative3D = this.isGpu3DScene() && this.tmodel.childHandles?.length > 0;
        if (hasNative3D) {
            this.encodeRenderPass(encoder, view);
            if (baseMembers.length) {
                const overlay = encoder.beginRenderPass({ colorAttachments: [{ view, loadOp: 'load', storeOp: 'store' }] });
                for (const member of baseMembers) {
                    member.canvas = this.canvas;
                    this.drawSharedGpuMember(overlay, member, this.canvas);
                }
                overlay.end();
            }
        } else {
            const basePass = encoder.beginRenderPass({
                colorAttachments: [{ view, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }]
            });
            this.drawIntoRenderPass(basePass);
            for (const member of baseMembers) {
                member.canvas = this.canvas;
                this.drawSharedGpuMember(basePass, member, this.canvas);
            }
            basePass.end();
        }
        for (const layer of this.sharedGpuLayers?.values() ?? []) {
            const pass = encoder.beginRenderPass({
                colorAttachments: [{
                    view: layer.context.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 0 },
                    loadOp: 'clear', storeOp: 'store'
                }]
            });
            const members = [...layer.members].sort((a, b) => Number(a.tmodel.val?.('zIndex') ?? 0) - Number(b.tmodel.val?.('zIndex') ?? 0));
            for (const member of members) {
                this.drawSharedGpuMember(pass, member, layer.canvas);
            }
            pass.end();
        }
        this.device.queue.submit([encoder.finish()]);
    }

    updateUniforms(viewport = undefined) {
        const bounds = this.canvasBounds ?? this.getParticleBounds();
        const width = viewport?.width ?? bounds.width;
        const height = viewport?.height ?? bounds.height;
        const offsetX = viewport?.contentOffsetX ?? this.canvasX;
        const offsetY = viewport?.contentOffsetY ?? this.canvasY;

        this.device.queue.writeBuffer(this.uniformBuffer, 0, new Float32Array([
            width, height, offsetX, offsetY, this.transitionStep, this.transitionActive ? 1 : 0, 0, 0
        ]));
    }

    async waitForPresentedFrame() {
        if (this.device) {
            await this.device.queue.onSubmittedWorkDone();
        }

        await new Promise(resolve => {
            requestAnimationFrame(() => {
                requestAnimationFrame(resolve);
            });
        });
    }
    
    render() {
        if (this.sharedGpuOwner) {
            this.sharedGpuOwner.requestSharedGpuFrame();
            return;
        }
        if (!this.device || !this.context || !this.mountCanvasLayer()) {
            return;
        }

        this.resizeCanvas();
        this.repositionCanvas();
        this.syncTModelSurfaces();

        if (this.sharedGpuMembers?.size) {
            this.renderSharedGpuScene();
            return;
        }
        const encoder = this.device.createCommandEncoder();
        this.encodeRenderPass(encoder, this.context.getCurrentTexture().createView());
        this.device.queue.submit([encoder.finish()]);
    }

    completeTransition() {
        if (!this.targetParticleBuffer || !this.transitionActive) {
            return;
        }

        const previousBuffer = this.particleBuffer;

        this.particleBuffer = this.targetParticleBuffer;
        this.targetParticleBuffer = previousBuffer;
        this.currentParticleData = this.targetParticleData;

        this.transitionStep = 0;
        this.transitionActive = false;
        this.boundsDirty = true;
        this.render();
    }
    
    async captureBitmap() {
        if (!this.canvas || !this.device || !this.context) {
            return;
        }

        const format = this.format;

        if (typeof format !== "string") {
            throw new Error("GPU renderer format is unavailable during capture.");
        }
        
        this.resizeCanvas();
        this.repositionCanvas();
        this.syncTModelSurfaces();

        const width = this.canvas.width;
        const height = this.canvas.height;
        const bytesPerRow = Math.ceil(width * 4 / 256) * 256;

        const device = this.device;
        const buffer = device.createBuffer({
            size: bytesPerRow * height,
            usage:
                globalThis.GPUBufferUsage.COPY_DST |
                globalThis.GPUBufferUsage.MAP_READ
        });

        let pixels;
        try {
            const texture = this.context.getCurrentTexture();
            const commandEncoder = device.createCommandEncoder();

            this.encodeRenderPass(commandEncoder, texture.createView());
            commandEncoder.copyTextureToBuffer(
                { texture },
                { buffer, bytesPerRow },
                { width, height }
            );
            device.queue.submit([commandEncoder.finish()]);

            await buffer.mapAsync(globalThis.GPUMapMode.READ);
            const mapped = new Uint8Array(buffer.getMappedRange());
            pixels = new Uint8ClampedArray(width * height * 4);
            const rowSize = width * 4;

            for (let y = 0; y < height; y++) {
                pixels.set(mapped.subarray(y * bytesPerRow, y * bytesPerRow + rowSize), y * rowSize);
            }
        } catch (error) {
            if (error.name !== "AbortError") {
                throw error;
            }
            // This private buffer is never unmapped while a read is pending.
            // A device teardown may abort the read before lost is delivered.
            await device.lost;
            const next = this.tmodel.particleRenderer;
            if (next !== this && next?.recovery) {
                await next.recovery;
                return next.captureBitmap();
            }
            if (!this.disposed) {
                throw error;
            }
            return;
        } finally {
            buffer.destroy();
        }

        if (format.startsWith("bgra")) {
            for (let i = 0; i < pixels.length; i += 4) {
                const red = pixels[i];

                pixels[i] = pixels[i + 2];
                pixels[i + 2] = red;
            }
        }

        for (let i = 0; i < pixels.length; i += 4) {
            const alpha = pixels[i + 3];

            if (alpha > 0 && alpha < 255) {
                const scale = 255 / alpha;

                pixels[i] = Math.min(255, Math.round(pixels[i] * scale));
                pixels[i + 1] = Math.min(255, Math.round(pixels[i + 1] * scale));
                pixels[i + 2] = Math.min(255, Math.round(pixels[i + 2] * scale));
            }
        }

        const canvas = document.createElement("canvas");

        canvas.width = width;
        canvas.height = height;

        const context = canvas.getContext("2d");

        context.putImageData(new ImageData(pixels, width, height), 0, 0);

        return createImageBitmap(canvas);
    }    

    updateScrollElements() {
        const nextElements = [
            ...new Set([
                this.tmodel.$dom?.element,
                this.tmodel.getParent()?.$dom?.element
            ].filter(Boolean))
        ];

        for (const element of this.scrollElements ?? []) {
            if (!nextElements.includes(element)) {
                element.removeEventListener("scroll", this.onScroll);
            }
        }

        for (const element of nextElements) {
            if (!(this.scrollElements ?? []).includes(element)) {
                element.addEventListener("scroll", this.onScroll, { passive: true });
            }
        }

        this.scrollElements = nextElements;
    }
    
    canHostCanvasLayer(element) {
        return !new Set([
            "IMG", "INPUT", "CANVAS", "VIDEO",
            "IFRAME", "OBJECT", "EMBED"
        ]).has(element.tagName);
    }


    getCanvasMount() {
        const source = this.tmodel.$dom?.element;

        if (!source) {
            return;
        }

        const external = !!this.tmodel.explodeChildrenState || !this.canHostCanvasLayer(source);

        return {
            source,
            host: external ? source.parentElement : source,
            external
        };
    }

    mountCanvasLayer() {
        if (!this.canvasLayer) {
            return false;
        }

        const mount = this.getCanvasMount();

        if (!mount?.host) {
            return false;
        }

        const { source, host, external } = mount;

        if (this.canvasLayer.parentElement !== host) {
            if (external) {
                source.after(this.canvasLayer);
            } else {
                host.prepend(this.canvasLayer);
            }
        }

        this.canvasHost = host;
        this.externalCanvasHost = external;

        if (external) {
            this.canvasLayer.style.left = source.style.left || "0px";
            this.canvasLayer.style.top = source.style.top || "0px";
            this.canvasLayer.style.transform = source.style.transform || "none";
            this.canvasLayer.style.transformOrigin = source.style.transformOrigin || "50% 50%";
            this.canvasLayer.style.zIndex = this.tmodel.explodeChildrenState ? String((Number(source.style.zIndex) || 0) + 1) : source.style.zIndex || "0";
        } else {
            this.canvasLayer.style.left = "0px";
            this.canvasLayer.style.top = "0px";
            this.canvasLayer.style.transform = "none";
            this.canvasLayer.style.zIndex = "0";
        }

        this.updateScrollElements();
        this.observeTModelSurfaces();

        return true;
    }
    
    isGpu3DScene() {
        const perspective = this.tmodel.val?.('perspective') ?? this.tmodel.targets?.perspective;
        return this.tmodel.targets?.renderer === 'gpu' && Number(perspective) > 0;
    }

    encodeRenderPass(commandEncoder, view) {
        if (this.isGpu3DScene() && this.tmodel.childHandles?.length) {
            this.renderer3D ??= new ParticleRenderer3D(this);
            this.renderer3D.encode(commandEncoder, view);
            return;
        }
        const renderPass = commandEncoder.beginRenderPass({
            colorAttachments: [{ view, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }]
        });
        this.drawIntoRenderPass(renderPass);
        renderPass.end();
    }

    drawIntoRenderPass(renderPass, viewport = undefined) {
        const canDraw = this.pipeline && this.bindGroup && this.particleBuffer && this.targetParticleBuffer &&
            this.explodeFragmentBuffer && this.particleCount > 0;
        const canDrawSurfaces = this.pipeline && this.bindGroup && this.surfaceParticleBuffer &&
            this.surfaceFragmentBuffer && this.surfaceParticleCount > 0;

        if (canDraw || canDrawSurfaces) {
            this.updateUniforms(viewport);
        }

        if (canDrawSurfaces) {
            renderPass.setPipeline(this.pipeline);
            renderPass.setVertexBuffer(0, this.surfaceParticleBuffer);
            renderPass.setVertexBuffer(1, this.surfaceParticleBuffer);
            renderPass.setVertexBuffer(2, this.surfaceFragmentBuffer);
            // Preserve the original single-draw path when no images are used.
            if (!this.surfaceTextureEntries.some(Boolean)) {
                renderPass.setBindGroup(0, this.bindGroup);
                renderPass.draw(6, this.surfaceParticleCount);
            } else {
                for (let i = 0; i < this.surfaceParticleCount;) {
                    const current = this.surfaceTextureEntries[i]?.bindGroup ?? this.bindGroup;
                    let end = i + 1;
                    while (end < this.surfaceParticleCount &&
                            (this.surfaceTextureEntries[end]?.bindGroup ?? this.bindGroup) === current) {
                        end++;
                    }
                    renderPass.setBindGroup(0, current);
                    renderPass.draw(6, end - i, 0, i);
                    i = end;
                }
            }
        }

        if (canDraw) {
            renderPass.setPipeline(this.pipeline);
            renderPass.setBindGroup(0, this.bindGroup);
            renderPass.setVertexBuffer(0, this.particleBuffer);
            renderPass.setVertexBuffer(1, this.targetParticleBuffer);
            renderPass.setVertexBuffer(2, this.explodeFragmentBuffer);

            const explodeState = this.tmodel.explodeChildrenState;
            const firstInstance = this.explodeTextureReady && explodeState ? explodeState.firstExplodeChild ?? 0 : 0;
            const instanceCount = this.particleCount - firstInstance;

            if (instanceCount > 0) {
                renderPass.draw(6, instanceCount, 0, firstInstance);
            }
        }

    }

    destroy() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.renderer3D?.destroy();
        this.renderer3D = undefined;
        const wasSharedGpuMember = !!this.sharedGpuOwner;
        if (wasSharedGpuMember) {
            this.sharedGpuOwner.unregisterSharedGpuMember(this);
        }
        if (this.sharedGpuLayers) {
            for (const layer of this.sharedGpuLayers.values()) {
                layer.context?.unconfigure();
                layer.holder?.remove();
            }
            this.sharedGpuLayers.clear();
            // Keep each child's owner pointer until its own destroy() so it
            // never destroys shared image-cache textures a second time.
            this.sharedGpuMembers?.clear();
        }
        if (this.sharedGpuFrame !== undefined) {
            cancelAnimationFrame(this.sharedGpuFrame);
            this.sharedGpuFrame = undefined;
        }
        this.surfaceMutationObserver?.disconnect();
        this.surfaceResizeObserver?.disconnect();
        if (this.surfaceObserverRoot && this.surfaceScrollListener) {
            this.surfaceObserverRoot.removeEventListener('scroll', this.surfaceScrollListener, true);
        }
        for (const element of this.surfacePaintedElements ?? []) {
            element.removeAttribute?.('data-targetjs-gpu-surface');
            element.removeAttribute?.('data-targetjs-gpu-image');
        }
        this.surfacePaintedElements?.clear();
        if (this.ownsImageTextureCache) {
            for (const entry of this.imageTextureCache?.values() ?? []) {
                entry.texture?.destroy();
            }
            this.imageTextureCache?.clear();
        }
        this.surfaceTextureEntries = [];
        this.surfaceObserverRoot = undefined;
        this.surfaceMutationObserver = undefined;
        this.surfaceResizeObserver = undefined;
        this.surfaceScrollListener = undefined;
        this.surfaceResizeObserved = new WeakSet();
        this.surfaceParticleCount = 0;
        this.surfaceParticleBuffer?.destroy();
        this.surfaceFragmentBuffer?.destroy();
        this.surfaceParticleBuffer = undefined;
        this.surfaceFragmentBuffer = undefined;

        for (const element of this.scrollElements ?? []) {
            element.removeEventListener("scroll", this.onScroll);
        }

        this.canvasSize = undefined;
        this.canvasBounds = undefined;
        this.boundsDirty = true;
        
        this.scrollElements = undefined;
        this.onScroll = undefined;
        
        this.particleBuffer?.destroy();
        this.targetParticleBuffer?.destroy();
        this.uniformBuffer?.destroy();
       
        if (!wasSharedGpuMember) {
            this.context?.unconfigure();
            this.canvasLayer?.remove();
        }
        
        this.explodeFragmentBuffer?.destroy();
        this.explodeTexture?.destroy();
        
        this.particleBuffer = undefined;
        this.targetParticleBuffer = undefined;
        this.uniformBuffer = undefined;

        this.bindGroup = undefined;
        this.pipeline = undefined;

        this.context = undefined;
        this.device = undefined;
        this.canvasLayer = undefined;
        this.canvasHost = undefined;
        this.canvas = undefined;
        this.format = undefined;

        this.transitionStep = 0;
        this.transitionActive = false;
        this.particleCount = 0;
        this.canvasBounds = undefined;
        this.currentParticleData = undefined;
        this.targetParticleData = undefined;
                
        this.explodeFragmentBuffer = undefined;
        this.explodeTexture = undefined;
        this.explodeSampler = undefined;
        this.explodeSourceCanvas = undefined;
        this.explodeTextureReady = false;

        this.initializationPromise = undefined;
        this.sharedGpuOwner = undefined;
        this.sharedGpuMembers = undefined;
        this.sharedGpuLayers = undefined;
        this.sharedGpuFrame = undefined;
        if (wasSharedGpuMember) {
            this.imageTextureCache = new Map();
        }
        this.ownsImageTextureCache = true;
        this.releaseDevice();
    }
}

export { ParticleRenderer };