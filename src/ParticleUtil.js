import { TargetParser } from "./TargetParser.js";
import { TargetUtil } from "./TargetUtil.js";
import { TUtil } from "./TUtil.js";

class ParticleUtil {

    static gpuRenderTargets = new Set([
        "x", "y", "z", "translateX", "translateY", "translateZ",
        "width", "height", "borderRadius", "backgroundColor",
        "rotate", "rotateX", "rotateY", "rotateZ",
        "opacity", "scale", "image"
    ]);
    
    static gpuRenderAliases = {
        background: "backgroundColor"
    };

    static childrenTargets = new Set(["addChildren", "children"]);

    static transientRuntimeFields = new Set([
        "particleRenderer",
        "childHandles",
        "particleValuesDirty",
        "particleRenderRequested",
        "pendingGpuChildren",
        "explodeCapturePromise",
        "layoutEpoch",
        "completeLayoutEpoch",
        "completeLayoutState",
        "layoutCompleteWaiters",
        "particleSyncPromise",
        "restoringParticleRuntime"
    ]);
    
    static affectsChildLayout(key) {
        return ["x", "y", "width", "height"].includes(ParticleUtil.getTargetName(key));
    }
    
    static affectsChildFlowLayout(key) {
        return ["width", "height"].includes(ParticleUtil.getTargetName(key));
    }

    static isChildrenTarget(key) {
        return ParticleUtil.childrenTargets.has(TargetUtil.getTargetName(key));
    }

    static getTargetName(key) {
        const cleanKey = TargetUtil.getTargetName(key);

        return ParticleUtil.gpuRenderAliases[cleanKey] || cleanKey;
    }

    static isGpuTarget(key) {
        return ParticleUtil.gpuRenderTargets.has(ParticleUtil.getTargetName(key));
    }

    static getTargetMode(key) {
        if (key.endsWith("$$")) {
            return "deferred";
        }

        if (key.endsWith("$")) {
            return "reactive";
        }

        return "immediate";
    }

    static isTransientRuntimeField(key) {
        return ParticleUtil.transientRuntimeFields.has(key);
    }

    static isFunctionBasedTarget(target) {
        if (typeof target === "function") {
            return true;
        }

        return TargetParser.isTargetSpecObject(target) && typeof target.value === "function";
    }

    static resolveValue(target, child) {
        if (typeof target === "function") {
            return ParticleUtil.resolveValue(target.call(child), child);
        }

        if (!TargetParser.isTargetSpecObject(target)) {
            return target;
        }

        const resolved = { ...target };

        if (typeof resolved.value === "function") {
            resolved.value = ParticleUtil.resolveValue(resolved.value.call(child), child);
        }

        return resolved;
    }

    static getInitialValue(target) {
        if (TargetParser.isValueStepsCycleArray(target)) {
            return target[0];
        }

        if (!TargetParser.isTargetSpecObject(target)) {
            return target;
        }

        if (TUtil.isDefined(target.initialValue)) {
            return ParticleUtil.getInitialValue(target.initialValue);
        }

        const value = target.value;

        if (TargetParser.isListTarget(value)) {
            return value.list[0];
        }

        if (!Array.isArray(value) || target.valueOnly === true) {
            return value;
        }

        const hasAnimation = ['steps', 'interval', 'easing', 'cycles'].some(key => TUtil.isDefined(target[key]));

        return TargetParser.isValueStepsCycleArray(value) || (hasAnimation && TargetParser.isPrimitiveArray(value)) ? value[0] : value;
    }

    static setInitialValue(child, key, value) {
        if (!child || !TUtil.isDefined(value)) {
            return;
        }

        child.val(key, value);
    }

    static requiresRuntime(key, target) {
        const mode = ParticleUtil.getTargetMode(key);


        if (TargetParser.isIntervalTarget(target)) {
            return true;
        }

        if (!ParticleUtil.isGpuTarget(key)) {
            return mode !== "immediate" || ParticleUtil.isFunctionBasedTarget(target) ||
                TargetParser.isTargetSpecObject(target) || TargetParser.isValueStepsCycleArray(target);
        }
        
        if (mode !== "immediate") {
            return true;
        }

        if (TargetParser.isValueStepsCycleArray(target)) {
            return true;
        }

        if (!TargetParser.isTargetSpecObject(target)) {
            return false;
        }

        const value = target.value;
        const steps = target.steps;

        const hasValues = Array.isArray(value) && value.length > 1;
        const hasSteps = Array.isArray(steps) ? steps.some(step => Number(step) > 0) : Number(steps) > 0;

        return hasValues ||
            hasSteps ||
            typeof value === "function" ||
            typeof steps === "function" ||
            TUtil.isDefined(target.interval) ||
            TUtil.isDefined(target.easing) ||
            TUtil.isDefined(target.cycles) ||
            TUtil.isDefined(target.loop) ||
            TUtil.isDefined(target.pauseOn) ||
            typeof target.onValueChange === "function" ||
            typeof target.onUpdate === "function" ||
            typeof target.onComplete === "function";
    }
    
    static compileChildDefinition(child, definition) {
        const renderDefinition = {};
        const runtimeTargets = [];

        const entries = Object.entries(definition).map(([key, target]) => {
            return {
                key,
                target,
                mode: target?.active === false ? "inactive" : ParticleUtil.getTargetMode(key),
                targetName: ParticleUtil.getTargetName(key),
                requiresRuntime: target?.active === false || ParticleUtil.requiresRuntime(key, target)
            };
        });

        for (const entry of entries) {
            const cleanKey = TargetUtil.getTargetName(entry.key);
            child.allTargetMap[cleanKey] = entry.key;
        }

        for (const entry of entries) {
            if (entry.mode !== "immediate" || ParticleUtil.isFunctionBasedTarget(entry.target)) {
                continue;
            }

            const resolved = ParticleUtil.resolveValue(entry.target, child);
            const initialValue = ParticleUtil.getInitialValue(resolved);

            ParticleUtil.setInitialValue(child, entry.targetName, initialValue);

            if (ParticleUtil.isGpuTarget(entry.key) && !entry.requiresRuntime) {
                renderDefinition[entry.targetName] = resolved;
            }
        }

        for (const entry of entries) {
            if (entry.mode !== "immediate" || !ParticleUtil.isGpuTarget(entry.key) || !ParticleUtil.isFunctionBasedTarget(entry.target)) {
                continue;
            }

            const resolved = ParticleUtil.resolveValue(entry.target, child);

            entry.requiresRuntime = ParticleUtil.requiresRuntime(entry.key, resolved);

            if (entry.requiresRuntime) {
                const initialValue = ParticleUtil.getInitialValue(resolved);

                if (TUtil.isDefined(initialValue)) {
                    renderDefinition[entry.targetName] = initialValue;
                    ParticleUtil.setInitialValue(child, entry.targetName, initialValue);
                }

                continue;
            }

            renderDefinition[entry.targetName] = resolved;
            ParticleUtil.setInitialValue(child, entry.targetName, ParticleUtil.getInitialValue(resolved));

            const resolvedValue = TargetParser.isTargetSpecObject(resolved) ? resolved.value : resolved;

            if (ParticleUtil.affectsChildLayout(entry.targetName) && !Array.isArray(resolvedValue)) {
                runtimeTargets.push({
                    key: entry.key,
                    targetName: entry.targetName,
                    mode: entry.mode,
                    target: TargetParser.isTargetSpecObject(entry.target) ? { ...entry.target } : { value: entry.target },
                    requiresRuntime: false,
                    requiresInitialResolution: false,
                    renderable: true
                });
            }
        }

        for (const [i, entry] of entries.entries()) {
            if (!entry.requiresRuntime) {
                continue;
            }

            const requiresInitialResolution = entry.mode === "immediate" && ParticleUtil.isGpuTarget(entry.key) && ParticleUtil.isFunctionBasedTarget(entry.target);

            const runtimeTarget = {
                key: entry.key,
                targetName: entry.targetName,
                mode: entry.mode,
                target: TargetParser.isTargetSpecObject(entry.target) ? { ...entry.target } : { value: entry.target },
                requiresRuntime: true,
                requiresInitialResolution,
                renderable: ParticleUtil.isGpuTarget(entry.key)
            };

            // Static fields may have been folded into the render definition. Only
            // link adjacent declarations, never an unrelated earlier animation.
            if (entry.mode === "reactive" && i > 0) {
                runtimeTarget.previousTargetName = entries[i - 1].targetName;
            }
            if (entries[i + 1]?.mode === "reactive") {
                runtimeTarget.hasReactiveFollower = true;
            }
            runtimeTargets.push(runtimeTarget);

            if (ParticleUtil.isGpuTarget(entry.key) && entry.mode === "immediate" && !ParticleUtil.isFunctionBasedTarget(entry.target)) {
                const resolved = ParticleUtil.resolveValue(entry.target, child);
                const initialValue = ParticleUtil.getInitialValue(resolved);

                renderDefinition[entry.targetName] = initialValue;
                ParticleUtil.setInitialValue(child, entry.targetName, initialValue);
            }
        }

        return {
            renderDefinition,
            runtimeTargets
        };
    }
}

export { ParticleUtil };