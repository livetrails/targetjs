import { TModelUtil } from "./TModelUtil.js";

class ParticleRenderer3D {
    constructor(renderer) {
        this.renderer = renderer;
        this.device = renderer.device;
        this.buffer = undefined;
        this.bufferSize = 0;
        this.uniformBuffer = undefined;
        this.depthTexture = undefined;
        this.depthWidth = 0;
        this.depthHeight = 0;
        this.pipelines = undefined;
        this.bindGroup = undefined;
        this.boundTexture = undefined;
    }

    static identity() {
        return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    }

    static multiply(a, b) {
        const out = new Array(16);
        for (let col = 0; col < 4; col++) {
            for (let row = 0; row < 4; row++) {
                let value = 0;
                for (let k = 0; k < 4; k++) {
                    value += a[k * 4 + row] * b[col * 4 + k];
                }
                out[col * 4 + row] = value;
            }
        }
        return out;
    }

    static translate(x, y, z) {
        return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
    }

    static scale(x, y = x, z = x) {
        return [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1];
    }

    static rotateX(degrees) {
        const a = degrees * Math.PI / 180;
        const c = Math.cos(a);
        const s = Math.sin(a);
        return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
    }

    static rotateY(degrees) {
        const a = degrees * Math.PI / 180;
        const c = Math.cos(a);
        const s = Math.sin(a);
        return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
    }

    static rotateZ(degrees) {
        const a = degrees * Math.PI / 180;
        const c = Math.cos(a);
        const s = Math.sin(a);
        return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    }

    static rotate3d(x, y, z, degrees) {
        const length = Math.hypot(x, y, z);
        if (!length) { return ParticleRenderer3D.identity(); }
        x /= length;
        y /= length;
        z /= length;
        const angle = degrees * Math.PI / 180;
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        const t = 1 - c;
        return [
            t * x * x + c, t * x * y + s * z, t * x * z - s * y, 0,
            t * x * y - s * z, t * y * y + c, t * y * z + s * x, 0,
            t * x * z + s * y, t * y * z - s * x, t * z * z + c, 0,
            0, 0, 0, 1
        ];
    }

    static skew(x, y = 0) {
        return [1, Math.tan(y * Math.PI / 180), 0, 0, Math.tan(x * Math.PI / 180), 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    }

    static operationMatrix(name, args) {
        const [a = 0, b = 0, c = 0, d = 0] = args;
        switch (name) {
            case 'translateX': return ParticleRenderer3D.translate(a, 0, 0);
            case 'translateY': return ParticleRenderer3D.translate(0, a, 0);
            case 'translateZ': return ParticleRenderer3D.translate(0, 0, a);
            case 'translate3d': return ParticleRenderer3D.translate(a, b, c);
            case 'rotate':
            case 'rotateZ': return ParticleRenderer3D.rotateZ(a);
            case 'rotateX': return ParticleRenderer3D.rotateX(a);
            case 'rotateY': return ParticleRenderer3D.rotateY(a);
            case 'rotate3d': return ParticleRenderer3D.rotate3d(a, b, c, d);
            case 'scale': return ParticleRenderer3D.scale(a);
            case 'scaleX': return ParticleRenderer3D.scale(a, 1, 1);
            case 'scaleY': return ParticleRenderer3D.scale(1, a, 1);
            case 'scaleZ': return ParticleRenderer3D.scale(1, 1, a);
            case 'scale3d': return ParticleRenderer3D.scale(a, b, c);
            case 'skew': return ParticleRenderer3D.skew(a, b);
            case 'skewX': return ParticleRenderer3D.skew(a);
            case 'skewY': return ParticleRenderer3D.skew(0, a);
            default: return undefined;
        }
    }

    static point(matrix, x, y, z = 0) {
        return {
            x: matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
            y: matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
            z: matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]
        };
    }

    static nodeMatrix(node, renderer) {
        const value = (key, fallback = 0) => {
            const raw = node.val(key);
            const number = Number(raw);
            return raw === undefined || raw === null || !Number.isFinite(number) ? fallback : number;
        };
        const width = value('width');
        const height = value('height');
        const x = value('x', Number(node.x) || 0);
        const y = value('y', Number(node.y) || 0);
        const values = { ...node.actualValues };
        for (const key of ['z', 'translateX', 'translateY', 'translateZ', 'rotate', 'rotateX', 'rotateY', 'rotateZ', 'scale',
                'scaleX', 'scaleY', 'scaleZ', 'scale3DX', 'scale3DY', 'scale3DZ', 'rotate3DX', 'rotate3DY', 'rotate3DZ',
                'rotate3DAngle', 'skewX', 'skewY']) {
            const current = node.val(key);
            if (current !== undefined && current !== null) { values[key] = current; }
        }
        delete values.x;
        delete values.y;
        const [originX, originY] = renderer?.getGpuGroupTransformOrigin?.(node, width, height) ?? [width / 2, height / 2];
        let matrix = ParticleRenderer3D.multiply(ParticleRenderer3D.translate(x, y, 0), ParticleRenderer3D.translate(originX, originY, 0));
        for (const { name, args } of TModelUtil.getTransformOperations(node, values)) {
            const operation = ParticleRenderer3D.operationMatrix(name, args);
            if (operation) { matrix = ParticleRenderer3D.multiply(matrix, operation); }
        }
        return ParticleRenderer3D.multiply(matrix, ParticleRenderer3D.translate(-originX, -originY, 0));
    }

    getWorldMatrix(child) {
        const path = [];
        for (let node = child; node?.gpuOwner === this.renderer.tmodel; node = node.parent) {
            path.unshift(node);
        }
        let matrix = ParticleRenderer3D.identity();
        for (const node of path) {
            matrix = ParticleRenderer3D.multiply(matrix, ParticleRenderer3D.nodeMatrix(node, this.renderer));
        }
        return matrix;
    }

    collect() {
        const opaque = [];
        const transparent = [];
        const children = this.renderer.tmodel.childHandles;
        const drawOrder = this.renderer.tmodel.getGpuDrawOrder?.() ?? children.map((child, i) => i);
        for (const index of drawOrder) {
            const child = children[index];
            if (!child?.exists()) {
                continue;
            }
            const values = child.actualValues;
            const width = Number(values.width ?? child.getWidth());
            const height = Number(values.height ?? child.getHeight());
            if (!(width > 0 && height > 0)) {
                continue;
            }
            let opacity = Number(values.opacity ?? 1);
            let visible = values.isVisible !== false;
            for (let parent = child.parent; parent?.gpuOwner === this.renderer.tmodel; parent = parent.parent) {
                opacity *= Number(parent.val('opacity') ?? 1);
                visible = visible && parent.val('isVisible') !== false;
            }
            if (!visible || !(opacity > 0)) {
                continue;
            }
            const fragment = this.renderer.getExplodeImageFragment(child, index);
            const color = fragment ? undefined : this.renderer.getBackgroundColor(values.backgroundColor ?? values.background);
            if (!fragment && !(color[3] > 0)) {
                continue;
            }
            let matrix = this.getWorldMatrix(child);
            if (child.parent?.selfParticle && child.parent.selfParticle !== child) {
                matrix = ParticleRenderer3D.multiply(matrix, ParticleRenderer3D.translate(0, 0, 0.25));
            }
            const depth = Math.max(0, Number(values.depth) || 0);
            const center = ParticleRenderer3D.point(matrix, width / 2, height / 2, depth / 2);
            const radius = Number(values.borderRadius) || 0;
            const item = { matrix, color, fragment, width, height, depth, radius, opacity, z: center.z, index };
            // An image may have transparent pixels. Blend it without writing depth.
            if (!fragment && color[3] * opacity >= 0.999) {
                opaque.push(item);
            } else {
                transparent.push(item);
            }
        }
        transparent.sort((a, b) => a.z - b.z || a.index - b.index);
        return { opaque, transparent };
    }

    ensureResources() {
        if (this.pipelines) {
            return;
        }
        const shader = this.device.createShaderModule({ code: `
            struct Camera {
                viewport: vec2f,
                offset: vec2f,
                focal: f32,
                padding: f32,
                center: vec2f,
            }
            @group(0) @binding(0) var<uniform> camera: Camera;
            @group(0) @binding(1) var explodeSampler: sampler;
            @group(0) @binding(2) var explodeTexture: texture_2d<f32>;

            struct VertexOut {
                @builtin(position) position: vec4f,
                @location(0) local: vec2f,
                @location(1) color: vec4f,
                @location(2) size: vec2f,
                @location(3) radius: f32,
                @location(4) opacity: f32,
                @location(5) sourceUv: vec2f,
                @location(6) @interpolate(flat) textured: f32,
            }

            @vertex fn vertexMain(
                @location(0) m0: vec4f, @location(1) m1: vec4f,
                @location(2) m2: vec4f, @location(3) m3: vec4f,
                @location(4) paint: vec4f, @location(5) geometry: vec4f, @location(6) boxInfo: vec4f,
                @builtin(vertex_index) vertexIndex: u32
            ) -> VertexOut {
                let corners = array<vec2f, 6>(
                    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
                    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0)
                );
                let depth = max(0.0, boxInfo.x);
                let face = vertexIndex / 6u;
                let local = corners[vertexIndex % 6u];
                let size = geometry.xy;
                let uv = local * 0.5 + vec2f(0.5);
                var point = vec3f(uv * size, 0.0);
                var lighting = 1.0;
                if (depth > 0.0) {
                    switch face {
                        case 0u: { point.z = depth; lighting = 1.0; }
                        case 1u: { point.z = 0.0; lighting = 0.45; }
                        case 2u: { point = vec3f(0.0, uv.y * size.y, uv.x * depth); lighting = 0.70; }
                        case 3u: { point = vec3f(size.x, uv.y * size.y, uv.x * depth); lighting = 0.83; }
                        case 4u: { point = vec3f(uv.x * size.x, 0.0, uv.y * depth); lighting = 0.76; }
                        default: { point = vec3f(uv.x * size.x, size.y, uv.y * depth); lighting = 0.63; }
                    }
                }
                let world = mat4x4f(m0, m1, m2, m3) * vec4f(point, 1.0);
                let focal = max(camera.focal, 10.0);
                let w = 1.0 - world.z / focal;
                let relative = world.xy - camera.center;
                let center = camera.center - camera.offset;
                let clip = vec2f(
                    relative.x * 2.0 / camera.viewport.x + (center.x * 2.0 / camera.viewport.x - 1.0) * w,
                    -relative.y * 2.0 / camera.viewport.y + (1.0 - center.y * 2.0 / camera.viewport.y) * w
                );
                var output: VertexOut;
                // Clip in homogeneous coordinates, including faces crossing
                // the camera. Keep the z=0 plane visible at short focal lengths.
                let nearPlane = min(200.0, focal * 0.02);
                let farPlane = max(50000.0, focal * 2.0);
                let clipDepth = (w - nearPlane / focal) * farPlane / (farPlane - nearPlane);
                output.position = vec4f(clip, clipDepth, w);
                output.local = local;
                output.textured = boxInfo.y;
                output.sourceUv = mix(paint.xy, paint.zw, uv);
                let tint = select(paint, vec4f(1.0), boxInfo.y > 0.5);
                output.color = vec4f(tint.rgb * lighting, tint.a);
                output.size = size;
                output.radius = select(geometry.z, 0.0, depth > 0.0);
                output.opacity = geometry.w;
                return output;
            }

            @fragment fn fragmentMain(input: VertexOut) -> @location(0) vec4f {
                let halfSize = max(input.size * 0.5, vec2f(0.0001));
                let radius = clamp(input.radius, 0.0, min(halfSize.x, halfSize.y));
                let pixel = input.local * halfSize;
                let q = abs(pixel) - (halfSize - vec2f(radius));
                let distance = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - radius;
                let aa = max(fwidth(distance), 0.0001);
                let coverage = select(1.0, 1.0 - smoothstep(-aa, aa, distance), radius > 0.0);
                if (coverage <= 0.0) {
                    discard;
                }
                var color = input.color;
                if (input.textured > 0.5) {
                    color *= textureSampleLevel(explodeTexture, explodeSampler, input.sourceUv, 0.0);
                }
                let alpha = color.a * input.opacity * coverage;
                return vec4f(color.rgb * alpha, alpha);
            }
        ` });
        const format = this.renderer.format;
        const buffer = [{
            arrayStride: 112, stepMode: 'instance', attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x4' },
                { shaderLocation: 1, offset: 16, format: 'float32x4' },
                { shaderLocation: 2, offset: 32, format: 'float32x4' },
                { shaderLocation: 3, offset: 48, format: 'float32x4' },
                { shaderLocation: 4, offset: 64, format: 'float32x4' },
                { shaderLocation: 5, offset: 80, format: 'float32x4' },
                { shaderLocation: 6, offset: 96, format: 'float32x4' }
            ]
        }];
        const groupLayout = this.device.createBindGroupLayout({
            entries: [
                { binding: 0, visibility: globalThis.GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
                { binding: 1, visibility: globalThis.GPUShaderStage.FRAGMENT, sampler: {} },
                { binding: 2, visibility: globalThis.GPUShaderStage.FRAGMENT, texture: {} }
            ]
        });
        const pipelineLayout = this.device.createPipelineLayout({ bindGroupLayouts: [groupLayout] });
        const create = writeDepth => this.device.createRenderPipeline({
            layout: pipelineLayout,
            vertex: { module: shader, entryPoint: 'vertexMain', buffers: buffer },
            fragment: {
                module: shader, entryPoint: 'fragmentMain', targets: [{
                    format,
                    blend: {
                        color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                        alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' }
                    }
                }]
            },
            primitive: { topology: 'triangle-list', cullMode: 'none' },
            depthStencil: { format: 'depth24plus', depthWriteEnabled: writeDepth, depthCompare: 'less-equal' }
        });
        this.pipelines = { opaque: create(true), transparent: create(false) };
        this.uniformBuffer = this.device.createBuffer({
            size: 32, usage: globalThis.GPUBufferUsage.UNIFORM | globalThis.GPUBufferUsage.COPY_DST
        });
    }

    ensureBindGroup() {
        // Capture can finish after the first frame or replace a previous burst.
        const { explodeTexture, explodeSampler } = this.renderer;
        if (this.bindGroup && this.boundTexture === explodeTexture) {
            return;
        }
        this.bindGroup = this.device.createBindGroup({
            layout: this.pipelines.opaque.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: this.uniformBuffer } },
                { binding: 1, resource: explodeSampler },
                { binding: 2, resource: explodeTexture.createView() }
            ]
        });
        this.boundTexture = explodeTexture;
    }

    ensureDepthTexture() {
        const { width, height } = this.renderer.canvas;
        if (this.depthTexture && this.depthWidth === width && this.depthHeight === height) {
            return;
        }
        this.depthTexture?.destroy();
        this.depthWidth = width;
        this.depthHeight = height;
        this.depthTexture = this.device.createTexture({
            size: { width, height }, format: 'depth24plus', usage: globalThis.GPUTextureUsage.RENDER_ATTACHMENT
        });
    }

    getBuffer(items) {
        const data = new Float32Array(items.length * 28);
        for (let i = 0; i < items.length; i++) {
            const { matrix, color, fragment, width, height, depth, radius, opacity } = items[i];
            const offset = i * 28;
            data.set(matrix, offset);
            // Share the existing four paint floats between RGBA and UV bounds.
            if (fragment) {
                this.renderer.writeExplodeUV(data, offset + 16, fragment);
            } else {
                data.set(color, offset + 16);
            }
            data.set([width, height, radius, opacity, depth, fragment ? 1 : 0, 0, 0], offset + 20);
        }
        if (data.byteLength > this.bufferSize) {
            this.buffer?.destroy();
            this.bufferSize = Math.max(112, data.byteLength);
            this.buffer = this.device.createBuffer({
                size: this.bufferSize, usage: globalThis.GPUBufferUsage.VERTEX | globalThis.GPUBufferUsage.COPY_DST
            });
        }
        if (data.byteLength) {
            this.device.queue.writeBuffer(this.buffer, 0, data);
        }
        return data.length / 28;
    }

    encode(commandEncoder, view) {
        this.ensureResources();
        this.ensureBindGroup();
        this.ensureDepthTexture();
        const owner = this.renderer;
        const bounds = owner.canvasBounds ?? owner.getParticleBounds();
        const viewport = [bounds.width, bounds.height];
        const perspective = Number(owner.tmodel.val('perspective') ?? owner.tmodel.targets.perspective) || 900;
        const center = [owner.getRenderWidth() / 2, owner.getRenderHeight() / 2];
        const data = new Float32Array([
            viewport[0], viewport[1], owner.canvasX ?? 0, owner.canvasY ?? 0, perspective, 0, center[0], center[1]
        ]);
        this.device.queue.writeBuffer(this.uniformBuffer, 0, data);
        const pass = commandEncoder.beginRenderPass({
            colorAttachments: [{ view, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }],
            depthStencilAttachment: {
                view: this.depthTexture.createView(), depthClearValue: 1,
                depthLoadOp: 'clear', depthStoreOp: 'store'
            }
        });
        const items = this.collect();
        const count = this.getBuffer([...items.opaque, ...items.transparent]);
        if (count) {
            pass.setBindGroup(0, this.bindGroup);
            pass.setVertexBuffer(0, this.buffer);
            const draw = (list, offset, pipeline) => {
                pass.setPipeline(pipeline);
                for (let i = 0; i < list.length;) {
                    const isBox = list[i].depth > 0;
                    let end = i + 1;
                    while (end < list.length && (list[end].depth > 0) === isBox) { end++; }
                    pass.draw(isBox ? 36 : 6, end - i, 0, offset + i);
                    i = end;
                }
            };
            draw(items.opaque, 0, this.pipelines.opaque);
            draw(items.transparent, items.opaque.length, this.pipelines.transparent);
        }
        pass.end();
    }

    destroy() {
        this.buffer?.destroy();
        this.uniformBuffer?.destroy();
        this.depthTexture?.destroy();
        this.buffer = undefined;
        this.uniformBuffer = undefined;
        this.depthTexture = undefined;
        this.pipelines = undefined;
        this.bindGroup = undefined;
        this.boundTexture = undefined;
    }
}

export { ParticleRenderer3D };