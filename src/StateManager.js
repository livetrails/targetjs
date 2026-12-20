import { TUtil } from "./TUtil.js";
import { tApp, App, getEvents, getRunScheduler, getLocationManager, getAnimationManager, getLoader } from "./App.js";
import { AnimationUtil } from "./AnimationUtil.js";
import { DomInit } from "./DomInit.js";
import { $Dom } from "./$Dom.js";
import { TargetExecutor } from "./TargetExecutor.js";
import { TargetParser } from "./TargetParser.js";
import { TargetUtil } from "./TargetUtil.js";
import { TModelUtil } from "./TModelUtil.js";
import { TModel } from "./TModel.js";
import { ParticleTModel } from "./ParticleTModel.js";
import { StateUtil } from "./StateUtil.js";
import { Easing } from "./Easing.js";
import { StateSnapshot } from "./StateSnapshot.js";

// Only client-declared, same-origin, simple GETs are eligible. A request
// found in serialized data is never used as a network destination.
function startupAddress(request) {
    const url = typeof request === "string" ? request : request?.url;
    if (typeof url !== "string" || (typeof request === "object" && Object.keys(request).some(key =>
        key !== "url" && !(["type", "method", "requestType"].includes(key) && request[key] === "GET")))) {
        throw new TypeError("TargetJS snapshot: automatic callback recovery requires a simple GET.");
    }
    const address = new URL(url, document.baseURI);
    if (address.origin !== globalThis.origin || !/^https?:$/.test(address.protocol) || address.username || address.password) {
        throw new TypeError("TargetJS snapshot: callback resource must be same-origin.");
    }
    return address;
}

// The publisher's HTML carries a separate checksum for each callback input.
// Bind it to the owner and client request. This detects mismatched data, it
// does not authenticate a page supplied by an untrusted publisher.
async function resourceDigest(oid, address, result) {
    const bytes = new TextEncoder().encode(JSON.stringify([oid, address.pathname, address.search, result]));
    const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

function hasFetchOutput(state, oid) {
    return Object.values(state.targetValues ?? {}).some(record => record?.invokerTargetName === "fetch" &&
        record.invokerTModel?.__targetjsTModelRef === oid && record.childAction?.length);
}

async function publishedResources(root) {
    if (!globalThis.crypto?.subtle) { return []; }
    const jobs = [];
    const loadKey = TUtil.getLoadTargetName("fetch");
    function visit({ oid, runtime, children }) {
        const state = runtime.state;
        const record = state.targetValues?.fetch;
        const results = state.actualValues?.[loadKey];
        if (record?.status === "complete" && record.executionCount === 1 && record.cycle === 0 &&
            Array.isArray(results) && results.length === 1 && typeof results[0] === "string" &&
            results[0] === state.actualValues.fetch &&
            ([...(state.callbackTargets?.values() ?? [])].includes("fetch") || hasFetchOutput(state, oid))) {
            let address;
            try { address = startupAddress(record.value); }
            catch { /* Unsupported requests are never embedded for reuse. */ }
            if (address) { jobs.push(resourceDigest(oid, address, results[0])); }
        }
        for (const child of children) { visit(child); }
    }
    visit(root);
    return Promise.all(jobs);
}

async function readStartupResource(request, expected, oid, resources) {
    const address = startupAddress(request);
    // Only restoreEmbedded supplies checksums from the trusted initial page.
    // Direct imports, legacy exports and unmatched requests keep the live check.
    if (resources?.size && typeof expected === "string" && globalThis.crypto?.subtle &&
        resources.has(await resourceDigest(oid, address, expected))) {
        return { result: expected, success: true, order: 0, fetchingPeriod: 0 };
    }
    const start = TUtil.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
        const response = await globalThis.fetch(address, { mode: "same-origin", signal: controller.signal });
        if (!response.ok) { throw new Error("TargetJS snapshot: callback resource failed to load."); }
        const result = await response.json();
        if (JSON.stringify(result) !== JSON.stringify(expected)) {
            throw new Error("TargetJS snapshot: callback resource changed since capture.");
        }
        return { result, success: true, order: 0, fetchingPeriod: TUtil.now() - start };
    } finally {
        clearTimeout(timeout);
    }
}

// Recreate only the client factories that own missing callbacks. Keep all
// model allocation local to synchronous work, including across slow reads.
async function recoverStartupCallbacks(app, savedApp, slots, missing, resources) {
    const clients = new Map();
    const needed = new Set();
    const providers = new Map();
    const fetchBranches = new Set();
    const loadKey = TUtil.getLoadTargetName("fetch");
    function collect(saved) {
        const keys = slots.get(saved.oid);
        let needsFetch = false;
        if (keys) {
            const state = saved.runtime.state;
            const names = new Set();
            for (const key of keys) {
                const writer = state.callbackTargets?.get(key);
                if (typeof writer === "string") {
                    names.add(writer);
                } else if (Array.isArray(state.actualValues[key]) && state.actualValues[loadKey]?.length === 1 &&
                    hasFetchOutput(state, saved.oid)) {
                    // Older pages did not record writers for arrays of callbacks.
                    names.add("fetch");
                }
            }
            if (names.size) { providers.set(saved.oid, names); }
            needsFetch = names.has("fetch");
        }
        let needsClient = missing.has(saved.oid);
        for (const child of saved.children) {
            collect(child);
            needsFetch ||= fetchBranches.has(child.oid);
            needsClient ||= needed.has(child.oid);
        }
        if (needsFetch) { fetchBranches.add(saved.oid); }
        if (needsClient) { needed.add(saved.oid); }
    }
    collect(savedApp);
    if (!providers.size) { return clients; }

    const counters = { ...App.oids };
    const registry = Object.create(null);
    let fields = Object.getOwnPropertyDescriptors(app);
    function isolated(run) {
        const { oids, tmodelIdMap } = App;
        const original = Object.getOwnPropertyDescriptors(app);
        function reset(descriptors) {
            for (const key of Object.keys(app)) {
                if (!Object.hasOwn(descriptors, key)) { delete app[key]; }
            }
            Object.defineProperties(app, descriptors);
        }
        try {
            App.oids = counters;
            App.tmodelIdMap = registry;
            reset(fields);
            run();
            fields = Object.getOwnPropertyDescriptors(app);
        } finally {
            App.oids = oids;
            App.tmodelIdMap = tmodelIdMap;
            reset(original);
        }
    }

    let readsCompleted = false;
    const reads = [];
    const deferred = [];
    const fetching = new Set();
    function visit(saved, live) {
        if (!live || live.type !== saved.type || !!live.particleRenderer !== !!saved.gpu) { return; }
        clients.set(saved.oid, live);
        const state = saved.runtime.state;
        const producers = providers.get(saved.oid);
        // Leaf models provide their methods directly on construction.
        if (!producers && !saved.children.length) { return; }
        const children = new Set();
        for (const child of saved.children) {
            if (needed.has(child.oid)) { children.add(child.oid); }
        }
        if (!producers && !children.size) { return; }
        // Discover independent reads before starting sibling builders that
        // might consume them. Commit results in tree order, not network order.
        if (!readsCompleted && fetchBranches.size && !fetchBranches.has(saved.oid)) {
            deferred.push(() => visit(saved, live));
            return;
        }
        const targets = [];
        const initialTargets = new Set(live.activeTargetList);
        for (const name of Object.keys(live.targetDefinitions)) {
            const declaration = Object.getOwnPropertyDescriptor(live.targetDefinitions, name).value;
            const key = name.replace(/^_/, "");
            const record = state.targetValues?.[key];
            if (record?.executionCount !== 1 || record.cycle !== 0 || /^on[A-Z]/.test(key)) { continue; }
            if (!declaration || declaration.loop || declaration.instances || declaration.interval ||
                declaration.steps || declaration.cycles) { continue; }
            const fn = typeof declaration === "function" ? declaration : declaration.value;
            const guard = declaration.enabledOn;
            if (fn?.constructor?.name === "AsyncFunction" || guard?.constructor?.name === "AsyncFunction") { continue; }
            const buildsChild = Array.isArray(record.childAction) &&
                record.childAction.some(action => children.has(action?.__targetjsTModelRef));
            const childTarget = /^(children|addChildren|child)\$?$/.test(key) ||
                (buildsChild && TargetParser.isPlainObject(declaration) && TargetParser.isChildObjectTarget(key, declaration));
            const active = initialTargets.has(key);
            if (key === "fetch" && producers?.has(key) && !readsCompleted) {
                const results = state.actualValues[loadKey];
                if (!active || record.status !== "complete" || !Array.isArray(results) || results.length !== 1 ||
                    typeof declaration.onSuccess !== "function" || declaration.onSuccess.constructor.name === "AsyncFunction" ||
                    (typeof guard === "function" ? !guard.call(live) : guard === false)) { continue; }
                const request = typeof fn === "function" ? TargetUtil.withContext(live, key, () => fn.call(live)) : fn;
                fetching.add(saved.oid);
                reads.push(async () => {
                    const response = await readStartupResource(request, results[0], saved.oid, resources);
                    return () => TargetUtil.withContext(live, key, () => {
                        live.val(loadKey, [response.result]);
                        live.val(key, response.result);
                        declaration.onSuccess.call(live, response);
                    });
                });
                continue;
            }
            if (/^fetch|[$+]$/.test(key) && !childTarget) { continue; }
            // A fetch completion can activate a private output builder once.
            const output = buildsChild && name.startsWith("_") && fetching.has(saved.oid) &&
                record.invokerTargetName === "fetch" && record.invokerTModel?.__targetjsTModelRef === saved.oid;
            const chainedChildren = childTarget && buildsChild && key.endsWith("$") && declaration.active !== false;
            if (!active && !chainedChildren && !output) { continue; }
            const input = readsCompleted && !buildsChild && !producers?.has(key) && typeof guard === "function" &&
                typeof state.actualValues[key] === "string" && Object.keys(declaration).every(k => k === "enabledOn" || k === "value");
            if (key !== "start" && !producers?.has(key) && !buildsChild && !input) { continue; }
            if (!childTarget && typeof fn !== "function") { continue; }
            const run = () => TargetUtil.withContext(live, key, () => {
                const enabled = typeof guard === "function" ? guard.call(live) : guard ?? true;
                if (!enabled) { return; }
                if (input) {
                    // A guarded text target can feed a sibling's child factory.
                    // Use only the value computed by the client itself.
                    if (enabled === state.actualValues[key]) { live.val(key, enabled); }
                } else if (childTarget) {
                    TargetExecutor.resolveTargetValue(live, key);
                } else {
                    fn.call(live);
                }
            });
            if (key === "start") { run(); }
            else { targets.push(run); }
        }
        function build() {
            for (const run of targets) { run(); }
            const generated = live.getChildren();
            // Two concurrent requests can have finished in the other order
            // at capture. Match generated children within their own parent.
            const ordered = readsCompleted && generated.length === saved.children.length &&
                generated.every((model, i) => model.type === saved.children[i].type &&
                    model.originalId === saved.children[i].originalId);
            const byId = ordered ? null : new Map(generated.map(child => [child.oid, child]));
            saved.children.forEach((child, i) => {
                if (!children.has(child.oid)) { return; }
                const model = ordered ? generated[i] : byId.get(child.oid);
                if (ordered && model.oid !== child.oid && !model.originalId) {
                    model.oid = child.oid;
                    model.oidNum = child.oidNum;
                }
                if (model?.oid === child.oid) { visit(child, model); }
            });
        }
        if (producers?.has("fetch")) {
            if (!fetching.has(saved.oid)) {
                throw new TypeError("TargetJS snapshot: missing or unsupported callback provider for " + saved.oid);
            }
            deferred.push(build);
        } else {
            build();
        }
    }

    isolated(() => {
        app._state = TUtil.cloneTargetDefinition(app._state);
        app.allChildrenList = [];
        app.allChildrenMap = {};
        app.dirtyLayout = false;
        visit(savedApp, app);
    });
    if (fetchBranches.size) {
        const loaded = await Promise.all(reads.map(read => read()));
        readsCompleted = true;
        if (tApp.unmounting) { throw new Error("TargetJS snapshot: unmounted during startup."); }
        isolated(() => {
            for (const apply of loaded) { apply(); }
            for (const build of deferred) { build(); }
        });
    }
    // Closures capture the exact queued App. Keep the temporary slots
    // available for path lookup until decode ends.
    clients.set(app.oid, Object.create(Object.getPrototypeOf(app), fields));
    return clients;
}

/**
 * It enables storing and restoring state.
 */
class StateManager {
    constructor() {
        this.stateCheckpoints = Object.create(null);
        this.scopedCheckpoints = new Map();
        this.restoreQueue = Promise.resolve();
    }
    
    captureRuntime(scope) {
        this.syncAnimationsForCheckpoint(scope);
        if (scope) {
            const { root, element, models } = scope;
            return {
                scopeOid: root.oid,
                rootAttributes: Array.from(element.attributes, attr => [attr.name, attr.value]),
                rootTag: scope.root.$dom?.element?.localName ?? null,
                capturedAt: TUtil.now(),
                rootSnapshot: root.createRuntimeSnapshot(),
                visibleOids: [...models.keys()].filter(oid => tApp.manager.visibleOidMap[oid] === models.get(oid)),
                loaderSnapshot: getLoader().createRuntimeSnapshot(scope),
                // Counters and scheduled page wake-ups belong to the live application.
                oids: {}, runSnapshot: []
            };
        }
        const runSnapshot = getRunScheduler().getSnapshot();
        return {
            capturedAt: TUtil.now(),
            oids: { ...App.oids },
            rootSnapshot: tApp.tRoot.createRuntimeSnapshot(),
            loaderSnapshot: getLoader().createRuntimeSnapshot(),
            visibleOids: Object.keys(tApp.manager.visibleOidMap),
            runSnapshot
        };
    }

    // Capture once. Both exports also retain the local checkpoint under key.
    async store(key = "default", options = {}) {
        const { format, portable } = options;
        if (format !== undefined && format !== "html" && format !== "memory") {
            throw new TypeError('Expected format "html" or "memory".');
        }
        // Keep the old portable flag working for existing JSON consumers.
        const html = format === "html" || (format === undefined && portable === undefined);
        const exportJson = format === undefined && portable === true;
        if (html) {
            const { build, bindings } = App.snapshot ?? {};
            options = { compact: true, build, bindings, ...options };
        }
        const scope = Object.hasOwn(options, "root") ? this.getScope(options.root) : undefined;
        const runtime = this.captureRuntime(scope);
        const $pageDom = scope ? scope.$dom : TModelUtil.getPageDom();
        const checkpoint = {
            ...runtime,
            key,
            html: $pageDom.innerHTML(),
            domState: TModelUtil.captureDomState($pageDom),
            ...(scope ? {} : {
                scrollLeft: $Dom.getWindowScrollLeft() || 0,
                scrollTop: $Dom.getWindowScrollTop() || 0
            }),
            gpuVisuals: Object.create(null),
            explodeSources: Object.create(null)
        };
        const models = (scope ? [...scope.models.values()] : Object.values(App.tmodelIdMap))
            .filter(model => model.particleRenderer);
        // Shared members are composited by their owner. Draw before cloning
        // so any newly created stacking layers are included in the preview.
        for (const { particleRenderer } of models) {
            if (particleRenderer.sharedGpuMembers?.size) { particleRenderer.render(); }
        }
        let snapshot, markup, page;
        const includeRoot = html && !!scope;
        if (html || exportJson) {
            const root = scope?.element ?? TModelUtil.getRootDom().getElement();
            snapshot = StateSnapshot.encode(runtime, root, Easing, options, includeRoot);
            markup = StateSnapshot.prepareGpuMarkup(root, models);
            if (html && !scope) {
                markup = StateSnapshot.preparePageLayout(root, runtime.rootSnapshot, markup);
            }
        }

        try {
            // Issue both readbacks before yielding. Wait for both even on
            // failure so late bitmaps cannot outlive the failed checkpoint.
            await this.finishCaptures([
                // Scoped restores keep their mount and never show a page overlay.
                (!scope || markup) && this.captureGpuVisuals(models, checkpoint.gpuVisuals),
                this.captureExplodeSources(models, checkpoint.explodeSources)
            ]);

            if (snapshot) { StateSnapshot.writeGpuImages(snapshot, checkpoint, markup, includeRoot); }
            if (html) {
                const resources = !scope && App.snapshot?.reuseResources !== false
                    ? await publishedResources(runtime.rootSnapshot) : [];
                page = StateSnapshot.page(snapshot, resources);
            }
            if (scope) {
                this.releaseGpuResources({ gpuVisuals: checkpoint.gpuVisuals });
                checkpoint.gpuVisuals = Object.create(null);
            }
            checkpoint.domTemplate = document.createElement("template");
            checkpoint.domTemplate.innerHTML = checkpoint.html;
        } catch (error) {
            this.releaseGpuResources(checkpoint);
            throw error;
        }

        if (scope) {
            const byRoot = this.scopedCheckpoints.get(key) ?? new Map();
            this.releaseGpuResources(byRoot.get(scope.root));
            byRoot.set(scope.root, checkpoint);
            this.scopedCheckpoints.set(key, byRoot);
        } else {
            this.releaseGpuResources(this.stateCheckpoints[key]);
            this.stateCheckpoints[key] = checkpoint;
        }
        return page ?? snapshot ?? checkpoint;
    }

    // A missing argument reads only the page. The local default save is
    // still available through restore("default") or toggle().
    restore(source, options = {}) {
        const embedded = arguments.length === 0;
        const promise = this.restoreQueue.then(() => embedded
            ? this.restoreEmbedded()
            : this.restoreCheckpoint(source, options));
        this.restoreQueue = promise.catch(error => {
            console.error("State restoration failed:", error);
        });
        return promise;
    }

    async restoreEmbedded() {
        const root = tApp.tRoot.$dom?.getElement();
        const script = StateSnapshot.embeddedScript(root);
        if (!script) { return false; }

        const model = await tApp.initialApp;
        if (model === null) {
            // Unmounted while waiting for App().
            script.remove();
            root.replaceChildren();
            return false;
        }
        const boot = { model, committed: false };
        try {
            const snapshot = StateSnapshot.readEmbedded(script);
            const { build, bindings, definitions, reuseResources } = App.snapshot ?? {};
            const resources = script.getAttribute("data-targetjs-resources");
            if (model && resources && reuseResources !== false) {
                boot.resources = new Set(resources.split(" "));
            }
            // Embedded metadata must never enter the string or markup importer.
            return await this.restoreSnapshot(snapshot, { build, bindings, definitions, reuseDom: true },
                { boot, appModel: model });
        } catch (error) {
            if (boot.committed) { throw error; }
            console.warn("TargetJS could not resume this page.", error);
            if (model) {
                root.replaceChildren();
                // The initial model may have inherited DOM-island defaults
                // from the stale markup. Recompute them on the empty root.
                if (model.targets.domIsland && !model.targetDefinitions.domIsland) {
                    model.targets = { ...model.targetDefinitions };
                    model._state = {};
                    model.initTargets();
                }
            }
            return false;
        } finally {
            script.remove();
        }
    }

    async restoreCheckpoint(source = "default", options = {}) {
        if (Object.hasOwn(options, "root") && !options.root) {
            throw new TypeError("A mounted root TModel is required.");
        }
        if (typeof source === "string" && !this.has(source, options)) {
            const text = source.trimStart();
            if (text.startsWith("<")) {
                const { snapshot, fragment } = StateSnapshot.parseHtml(text);
                // Preserve the App object when importing a page into a running app.
                const current = snapshot.scopeOid === undefined ? App.tmodelIdMap[snapshot.appOid] : undefined;
                const appModel = current?.parent === tApp.tRoot ? current : undefined;
                const { build, bindings, definitions } = App.snapshot ?? {};
                return this.restoreSnapshot(snapshot, { build, bindings, definitions, ...options }, { fragment, appModel });
            }
            if (text.startsWith("{")) {
                source = JSON.parse(text);
            }
        }

        const object = source && typeof source === "object";
        const local = !object || !!source.domTemplate?.content;
        const saved = object ? source : this.get(source, options);
        if (!saved) { return false; }

        // Only a caller-supplied portable object can carry a separate HTML field.
        let fragment;
        if (!local) {
            const html = Object.hasOwn(saved, "html") ? saved.html : undefined;
            const reuseDom = options.reuseDom ?? html === undefined;
            if (!reuseDom) {
                fragment = StateSnapshot.parseMarkup(html);
                if (fragment.querySelector("script")) {
                    throw new TypeError("TargetJS snapshot: invalid HTML fragment");
                }
            }
        }
        return this.restoreSnapshot(saved, options, { local, fragment });
    }

    async restoreSnapshot(saved, options, { local = false, fragment, appModel, boot }) {
        const explicit = Object.hasOwn(options, "root");
        const scoped = saved.scopeOid !== undefined;
        if (explicit && !scoped) { throw new Error("A full page snapshot cannot be restored into one model."); }
        const model = scoped ? options.root ?? App.tmodelIdMap[saved.scopeOid] : tApp.tRoot;
        if (scoped && (!model || model.oid !== saved.scopeOid)) {
            throw new Error("The saved model does not match this root.");
        }
        if (local) {
            if (scoped) {
                if (this.scopedCheckpoints.get(saved.key)?.get(model) !== saved) {
                    throw new Error("This scoped checkpoint is no longer available.");
                }
                return this.applyScopedCheckpoint(model, saved, { reuseDom: options.reuseDom === true });
            }
            return this.applyCheckpoint(saved, { reuseDom: options.reuseDom === true });
        }

        const root = scoped ? this.getScope(model).element : TModelUtil.getRootDom().getElement();
        const reuseDom = options.reuseDom ?? !fragment;
        if (reuseDom) {
            fragment = undefined;
        }

        // All external data and image checks run before disturbing the page.
        let clients;
        const recover = boot?.model ? async (data, slots, missing) => {
            clients = await recoverStartupCallbacks(appModel, data, slots, missing, boot.resources);
            return clients;
        } : undefined;
        const checkpoint = await StateSnapshot.decode(saved, fragment ?? root, Easing, model,
            appModel ? { ...options, bootstrapApp: appModel } : options, recover);
        try {
            await StateSnapshot.prepareGpuRestore(checkpoint, saved, TUtil);
            const restoreOptions = { portable: true, reuseDom, fragment, appModel, clients, startup: !!boot?.model };
            if (boot) { boot.committed = true; }
            if (scoped) { return await this.applyScopedCheckpoint(model, checkpoint, restoreOptions); }
            return await this.applyCheckpoint(checkpoint, restoreOptions);
        } finally {
            // The renderer copies each decoded source into its own canvas.
            // Keyed local bitmaps remain usable until clear() or replacement.
            this.releaseGpuResources(checkpoint);
        }
    }

    async applyCheckpoint(checkpoint, { portable = false, reuseDom = false, fragment, appModel, clients, startup = false }) {
        TargetUtil.currentTargetName = undefined;
        TargetUtil.currentTModel = undefined;
        if (!startup) {
            getLoader().clear();
            await tApp.stop({ discardState: true });
            getLocationManager().cancelCurrentCalculation();
            await tApp.reset({ discardState: true, skipSchedulerReset: true });
        }

        const reuseModels = clients ?? StateSnapshot.callbackOwners(checkpoint.rootSnapshot, App.tmodelIdMap);
        if (appModel) { reuseModels.set(appModel.oid, appModel); }
        const allocated = startup && App.oids;
        App.oids = {};
        App.tmodelIdMap = {};
        const { root, tmodelIdMap, models } = StateUtil.fromRuntimeSnapshot(checkpoint.rootSnapshot, TModel, {
            timeOffset: TUtil.now() - checkpoint.capturedAt,
            consumeDecoded: portable,
            bootstrapRoot: portable ? tApp.tRoot : undefined,
            reuseModels: reuseModels.size ? reuseModels : undefined,
            GpuModelClass: ParticleTModel
        });

        tApp.tRoot = root;
        App.oids = { ...checkpoint.oids };
        // Preserve IDs allocated synchronously by later App() calls during startup.
        if (allocated) {
            for (const [type, next] of Object.entries(allocated)) {
                App.oids[type] = Math.max(App.oids[type] ?? 0, next);
            }
        }
        App.tmodelIdMap = tmodelIdMap;
        getLoader().restoreRuntimeSnapshot(checkpoint.loaderSnapshot, tmodelIdMap);

        const restorePage = !portable && !reuseDom;
        if (restorePage) {
            const $pageDom = TModelUtil.getPageDom();
            $pageDom.getElement().replaceChildren(checkpoint.domTemplate.content.cloneNode(true));
            TModelUtil.restoreMountedDom($pageDom, checkpoint.domState);
        }
        root.$dom = TModelUtil.getRootDom();
        if (fragment) { root.$dom.getElement().replaceChildren(fragment); }
        const previews = StateSnapshot.removeStaleGpuLayers(root.$dom.getElement());
        if (portable) {
            const resized = root.val("screenWidth") !== $Dom.getScreenWidth() ||
                root.val("screenHeight") !== $Dom.getScreenHeight();
            const now = TUtil.now();
            if (resized) { tApp.resizeLastUpdate = now; }
            for (const model of models) {
                if (model.targets.onResize) { model.lastResizeHandledTime = resized ? 0 : now; }
            }
        }

        try {
            if (restorePage) { this.showGpuRestoreVisuals(checkpoint.gpuVisuals); }
            const visibleModels = checkpoint.visibleOids.map(oid => tmodelIdMap[oid]).filter(Boolean);
            const restoredWithDom = this.connectRestoredDoms(visibleModels, models);
            if (portable) { this.resumePageLayout(root.$dom.getElement(), tmodelIdMap); }
            tApp.manager.activatePendingTargetsAfterDom(restoredWithDom, { restoredDoneTargets: !portable });
            root.markLayoutDirty("checkpointRestore");
            await tApp.start({ skipSchedulerReset: true });

            if (restorePage) {
                const $pageDom = TModelUtil.getPageDom();
                TModelUtil.restoreMountedDom($pageDom, checkpoint.domState);
                await TModelUtil.restoreScroll(checkpoint);
                await TModelUtil.restoreDomInteractionState($pageDom, checkpoint.domState);
            }

            await this.resumeGpuModels(models, checkpoint, portable);
            getRunScheduler().restoreSnapshot(checkpoint.runSnapshot);
            for (const preview of previews) { preview.remove(); }
            return true;
        } finally {
            if (restorePage) { this.hideGpuRestoreVisuals(); }
        }
    }

    async resumeGpuModels(models, checkpoint, portable) {
        const hosts = models.filter(model => model instanceof ParticleTModel);
        const results = await Promise.allSettled(hosts.map(model =>
            StateSnapshot.reconnectGpu(model, checkpoint.explodeSources?.[model.oid])));
        const failed = results.find(result => result.status === "rejected");
        if (failed) { throw failed.reason; }
        if (portable) {
            for (const [index, host] of hosts.entries()) {
                if (!results[index].value && host.hasDom() && host.isVisible() &&
                        (host.gpuChildrenEnabled || host.gpuSurfaceModels?.size)) {
                    throw new Error(`TargetJS could not restore the GPU renderer for ${host.oid}.`);
                }
            }
        }
        for (const host of hosts) { host.particleRuntime.resumeRestored(); }
    }

    // A scoped restore keeps the root model and its DOM element in place.
    // Never widen a missing or detached scope to the entire page.
    getScope(root) {
        if (!(root instanceof TModel) || root === tApp.tRoot || App.tmodelIdMap[root.oid] !== root ||
                (root.$dom && !root.$dom.element?.isConnected)) {
            throw new Error("An attached TModel below the application root is required.");
        }
        // A logical tree with no rendered elements has only runtime data.
        const $dom = root.$dom ?? new $Dom(document.createElement("div"));
        const element = $dom.element;
        for (let node = root; node !== tApp.tRoot; node = node.parent) {
            if (!node.parent || !node.exists()) { throw new Error("Detached snapshot root."); }
        }
        const models = new Map();
        const members = new Set();
        const ids = new Set();
        const addParticle = child => {
            if (members.has(child)) { return; }
            members.add(child);
            ids.add(child.oid);
            for (const item of child.logicalChildren ?? []) { addParticle(item); }
        };
        const visit = model => {
            if (model.$dom?.element?.isConnected && !element.contains(model.$dom.element)) {
                throw new Error("Choose a root that contains all child DOM nodes.");
            }
            models.set(model.oid, model);
            members.add(model);
            ids.add(model.oid);
            model.getChildren();
            for (const child of model.allChildrenList) { visit(child); }
            for (const child of model.gpuTreeRoots ?? []) { addParticle(child); }
            for (const child of model.childHandles ?? []) { addParticle(child); }
        };
        visit(root);
        for (const node of element.querySelectorAll("[tgjs]")) {
            if (!models.has(node.id)) {
                throw new Error("The chosen element also contains a model outside this scope.");
            }
        }
        const requireMember = model => {
            if (!members.has(model)) {
                throw new Error("Choose the common parent of models sharing a GPU canvas.");
            }
        };
        for (const model of models.values()) {
            const renderer = model.particleRenderer;
            if (renderer?.sharedGpuOwner) { requireMember(renderer.sharedGpuOwner.tmodel); }
            if (model.gpuSurfaceOwner) { requireMember(model.gpuSurfaceOwner); }
            for (const member of renderer?.sharedGpuMembers ?? []) { requireMember(member.tmodel); }
            for (const surface of model.gpuSurfaceModels ?? []) { requireMember(surface); }
        }
        return { root, element, $dom, models, members, ids };
    }

    detachScope(scope) {
        const { root, models, members, ids } = scope;
        const manager = tApp.manager;
        const location = getLocationManager();
        const events = getEvents();
        getLoader().detachScope(scope);
        for (const [key, event] of Object.entries(events.attachedEventMap ?? {})) {
            if (!ids.has(key.split(" ")[0])) { continue; }
            if (key.endsWith(" dom")) {
                event.$dom.detachEvent(event.event, events.bindedHandleEvent, event.capture);
            }
            delete events.attachedEventMap[key];
        }
        for (const key of Object.keys(events.eventTargetMap ?? {})) {
            if (ids.has(key.split(" ")[0])) { delete events.eventTargetMap[key]; }
        }
        for (const [key, event] of manager.targetExecutionEvents ?? []) {
            if (members.has(event.model)) { manager.targetExecutionEvents.delete(key); }
        }
        root.parent.removeFromActiveChildren(root);
        root.parent.removeFromUpdatingChildren(root);
        root.parent.removeFromAnimatingChildren(root);
        for (const model of members) {
            if (App.tmodelIdMap[model.oid] === model) { delete App.tmodelIdMap[model.oid]; }
            location.domIslandSet.delete(model);
            location.earlyVisualTargets?.delete(model);
            if (location.visibleChildrenLengthMap) { delete location.visibleChildrenLengthMap[model.oid]; }
            if (location.updatedContainerMap) { delete location.updatedContainerMap[model.oid]; }
            manager.domPolicyMap.delete(model.oid);
            manager.deletedTModelRoots.delete(model);
            for (const map of [manager.visibleOidMap, manager.preservedDomMap, manager.noDomMap, manager.targetMethodMap]) {
                delete map[model.oid];
            }
        }
        for (const list of Object.values(manager.lists)) {
            for (let i = list.length - 1; i >= 0; i--) {
                if (members.has(list[i]) || members.has(list[i]?.tmodel)) { list.splice(i, 1); }
            }
        }
        for (const model of models.values()) {
            if (model.hasAnimatingTargets()) { model.cancelAnimation({ mode: "hold", commitStyle: false }); }
            model.disposeRuntimeDerivedState?.();
            if (model !== root) { model.$dom = null; }
        }
    }

    checkScopedIds(scope, checkpoint) {
        const ids = new Set();
        const surfaceIds = new Set();
        const reserve = oid => {
            if (!oid || oid === "__proto__" || ids.has(oid)) { throw new Error("Invalid or duplicate scoped model ID."); }
            const existing = App.tmodelIdMap[oid];
            if (existing && !scope.members.has(existing)) {
                throw new Error(`Model ${oid} is already in use outside the selected scope.`);
            }
            ids.add(oid);
        };
        const group = node => {
            if (node.isGroup) { reserve(node.oid); }
            for (const child of node.children ?? []) { group(child); }
        };
        const visit = saved => {
            reserve(saved.oid);
            const live = scope.models.get(saved.oid);
            if (live && (live.type !== saved.type || !!saved.gpu !== !!live.particleRenderer)) {
                throw new Error(`Incompatible model ${saved.oid}.`);
            }
            if (saved.gpuOwnerOid) { surfaceIds.add(saved.gpuOwnerOid); }
            if (saved.gpu) {
                for (const oid of saved.gpu.surfaces) { surfaceIds.add(oid); }
                const fields = saved.runtime.fields;
                for (const child of fields.childHandleRuntimeStates) { reserve(child.oid); }
                for (const node of fields.gpuLogicalTreeStates ?? []) { group(node); }
            }
            for (const child of saved.children) { visit(child); }
        };
        visit(checkpoint.rootSnapshot);
        for (const oid of surfaceIds) {
            if (!ids.has(oid)) { throw new Error("A GPU surface is outside this snapshot."); }
        }
        if (checkpoint.rootSnapshot.oid !== scope.root.oid) {
            throw new Error("The snapshot does not belong to this model.");
        }
        getLoader().validateScopedSnapshot(checkpoint.loaderSnapshot, ids);
    }

    async applyScopedCheckpoint(root, checkpoint, { portable = false, reuseDom, fragment }) {
        const scheduler = getRunScheduler();
        // A click can run inside a sliced layout pass. Wait for its commit
        // without cancelling the scheduler or any other model's work.
        while (scheduler.slicePending || scheduler.domProcessing === 1 ||
                (scheduler.runningFlag && scheduler.domProcessing !== 2)) {
            await new Promise(resolve => requestAnimationFrame(resolve));
        }
        const scope = this.getScope(root);
        this.checkScopedIds(scope, checkpoint);
        const { element, $dom: $root } = scope;
        const mountedRoot = root.$dom;
        if (checkpoint.rootTag !== (mountedRoot?.element?.localName ?? null)) {
            throw new Error("The saved root has a different DOM mount.");
        }
        const keepFocus = element.contains(element.ownerDocument.activeElement);
        if (!reuseDom && !fragment) { fragment = checkpoint.domTemplate.content.cloneNode(true); }
        const attrs = new Map(checkpoint.rootAttributes);
        if (!reuseDom) {
            if ((attrs.get("id") ?? null) !== element.getAttribute("id")) {
                throw new Error("The mounted root ID differs from the saved root.");
            }
            const probe = element.cloneNode(false);
            for (const [name, value] of attrs) { probe.setAttribute(name, value); }
        }
        this.detachScope(scope);
        const { models, tmodelIdMap } = StateUtil.fromRuntimeSnapshot(checkpoint.rootSnapshot, TModel, {
            timeOffset: TUtil.now() - checkpoint.capturedAt,
            consumeDecoded: portable,
            GpuModelClass: ParticleTModel,
            reuseModels: scope.models,
            externalModels: App.tmodelIdMap,
            oidCounters: App.oids
        });
        Object.assign(App.tmodelIdMap, tmodelIdMap);
        if (!reuseDom) {
            for (const name of element.getAttributeNames()) {
                if (!attrs.has(name)) { element.removeAttribute(name); }
            }
            for (const [name, value] of attrs) {
                if (element.getAttribute(name) !== value) { element.setAttribute(name, value); }
            }
            element.replaceChildren(fragment);
        }
        root.$dom = mountedRoot;
        const previews = StateSnapshot.removeStaleGpuLayers(element);
        const mounted = mountedRoot ? [root] : [];
        for (const node of element.querySelectorAll("[tgjs]")) {
            const model = tmodelIdMap[node.id];
            if (!model || model === root) { continue; }
            model.$dom = new $Dom(node);
            mounted.push(model);
        }
        getLoader().restoreRuntimeSnapshot(checkpoint.loaderSnapshot, tmodelIdMap, { scoped: true });
        if (!portable && !reuseDom) {
            TModelUtil.restoreMountedDom($root, checkpoint.domState);
            if (checkpoint.domState.scrollPositions[0]?.index !== 0) {
                element.scrollLeft = 0;
                element.scrollTop = 0;
            }
        }
        this.normalizeRestoredModels(models);
        const manager = tApp.manager;
        for (const model of mounted) {
            if (model.isDomIsland()) { getLocationManager().domIslandSet.add(model); }
            if (model.isIncluded() && model.isVisible()) { manager.visibleOidMap[model.oid] = model; }
        }
        getEvents().attachEvents?.(mounted);
        if (root.activeTargetList.length) { root.parent.addToActiveChildren(root); }
        if (root.updatingTargetList.length) { root.parent.addToUpdatingChildren(root); }
        manager.activatePendingTargetsAfterDom(mounted, { restoredDoneTargets: false });
        root.markLayoutDirty("scopeRestore");
        scheduler.schedule(0, "restore-" + root.oid);
        if (!portable && !reuseDom) {
            await TModelUtil.restoreDomInteractionState($root, checkpoint.domState, { focus: keepFocus ? "editable" : "none" });
        }
        await this.resumeGpuModels(models, checkpoint, portable);
        for (const preview of previews) { preview.remove(); }
        return true;
    }

    syncAnimationsForCheckpoint(scope) {
        const keysByTModel = new Map();

        for (const record of getAnimationManager().recordMap.values()) {
            if (scope && scope.models.get(record.tmodel.oid) !== record.tmodel) { continue; }
            if (record.status === "canceled" || record.status === "detached") {
                continue;
            }

            AnimationUtil.updateTModelFromRecord(record);

            let keys = keysByTModel.get(record.tmodel);

            if (!keys) {
                keys = new Set();
                keysByTModel.set(record.tmodel, keys);
            }

            keys.add(record.originalKey);
        }

        for (const [tmodel, keys] of keysByTModel) {
            TModelUtil.commitAnimatedStyles(tmodel, keys);
        }
    }

    normalizeRestoredModels(tmodels) {
        const uniqueModels = TUtil.uniqueTModels(tmodels);

        for (const tmodel of uniqueModels) {
            const animatingKeys = new Set(tmodel.getAnimatingTargets());

            if (animatingKeys.size && tmodel.hasDom()) {
                TModelUtil.commitAnimatedStyles(tmodel, animatingKeys);
            }

            tmodel.viewport = undefined;
            tmodel.visibilityStatus = undefined;
            tmodel.currentStatus = "new";
            tmodel.originWindowEpoch = -1;

            tmodel.domHeightTimestamp = 0;
            tmodel.domWidthTimestamp = 0;

            tmodel.dirtyLayout = false;
            tmodel.markLayoutDirty("stateRestore");
        }

        TargetUtil.convertAnimatingTargetsToUpdating(uniqueModels);

        return uniqueModels;
    }

    // Measure each responsive container once, before changing any styles.
    // Install the new coordinates before onResize can read an old position
    // as the starting point of a new animation.
    resumePageLayout(root, models) {
        const sizes = new Map();
        const pending = [];
        for (const el of root.querySelectorAll("[tgjs][data-tj-layout]")) {
            const model = models[el.id];
            const parent = model?.parent;
            const key = el.getAttribute("data-tj-layout");
            if (!parent || model.$dom?.element !== el || parent.$dom?.element !== el.parentElement ||
                (key !== "width" && key !== "x")) { continue; }
            if (key === "x" ? !el.style.left.startsWith("calc(") : el.style.width !== "100%") { continue; }
            if (!sizes.has(parent) && parent.isDomIsland()) {
                parent.calcAbsolutePositionFromDom();
                sizes.set(parent, parent.getWidth());
            }
            const width = sizes.get(parent);
            let value = model.val(key);
            if (Number.isFinite(width) && width > 0) {
                value = key === "width" ? width : (width - model.getWidth()) / 2;
            }
            if (key === "width") { sizes.set(model, value); }
            pending.push({ el, model, key, value });
        }
        for (const { el, model, key, value } of pending) {
            el.removeAttribute("data-tj-layout");
            if (key === "x") { el.style.left = "0px"; }
            const saved = model.val(key);
            if (value !== saved) {
                model.val(key, value);
                const record = model.targetValues[key];
                if (record?.status === "complete" && record.value === saved) {
                    record.actual = record.value = value;
                }
            }
            model.calcAbsolutePosition(model.getX(), model.getY());
            TModelUtil.fixStyle(model, { keys: [key] });
        }
    }

    connectRestoredDoms(visibleModels, allModels) {
        const restoredDoms = DomInit.initCacheDoms(visibleModels);
        const restoredWithDom = TUtil.uniqueTModels([...visibleModels, ...restoredDoms]);

        this.normalizeRestoredModels(allModels);

        tApp.manager.visibleOidMap = {};

        for (const tmodel of restoredWithDom) {
            if (tmodel.isIncluded() && tmodel.isVisible()) {
                tApp.manager.visibleOidMap[tmodel.oid] = tmodel;
            }
        }

        return restoredWithDom;
    }

    getGpuVisualClipRect(element) {
        const rect = element.getBoundingClientRect();

        let left = Math.max(0, rect.left);
        let top = Math.max(0, rect.top);
        let right = Math.min(window.innerWidth, rect.right);
        let bottom = Math.min(window.innerHeight, rect.bottom);

        for (let parent = element.parentElement; parent; parent = parent.parentElement) {
            const style = getComputedStyle(parent);
            const parentRect = parent.getBoundingClientRect();

            const clipsX = ["hidden", "clip", "auto", "scroll"].includes(style.overflowX);
            const clipsY = ["hidden", "clip", "auto", "scroll"].includes(style.overflowY);

            if (clipsX) {
                left = Math.max(left, parentRect.left);
                right = Math.min(right, parentRect.right);
            }

            if (clipsY) {
                top = Math.max(top, parentRect.top);
                bottom = Math.min(bottom, parentRect.bottom);
            }

            if (right <= left || bottom <= top) {
                return {
                    left,
                    top,
                    width: 0,
                    height: 0
                };
            }
        }

        return {
            left,
            top,
            width: right - left,
            height: bottom - top
        };
    }
    
    async captureGpuVisuals(models, visuals) {
        // Read every layer in the same frame. The ordinary captureBitmap
        // redraw only includes the owner's own particles on shared canvases.
        const jobs = Array.from(StateSnapshot.getGpuLayers(models), async ({ id, canvas, renderer, shared }) => {
            const rect = canvas.getBoundingClientRect();
            const clip = this.getGpuVisualClipRect(canvas);
            if (clip.width <= 0 || clip.height <= 0) { return; }
            const bitmap = shared ? await createImageBitmap(canvas) : await renderer.captureBitmap();
            if (bitmap) {
                visuals[id] = {
                    bitmap,
                    left: rect.left, top: rect.top, width: rect.width, height: rect.height,
                    clipLeft: clip.left, clipTop: clip.top, clipWidth: clip.width, clipHeight: clip.height
                };
            }
        });
        await this.finishCaptures(jobs);
        return visuals;
    }

    async captureExplodeSources(models, sources) {
        const jobs = models.map(async model => {
            const renderer = model.particleRenderer;
            if (!renderer || !model.explodeChildrenState) { return; }
            if (!renderer.explodeSourceCanvas && model.explodeCapturePromise) {
                await model.explodeCapturePromise;
            }
            const source = await renderer.captureExplodeSourceBitmap?.();
            if (source) { sources[model.oid] = source; }
        });
        await this.finishCaptures(jobs);
        return sources;
    }

    async finishCaptures(jobs) {
        const results = await Promise.allSettled(jobs);
        const failed = results.find(result => result.status === "rejected");
        if (failed) { throw failed.reason; }
    }

    showGpuRestoreVisuals(visuals) {
        this.hideGpuRestoreVisuals();

        if (!Object.keys(visuals || {}).length) {
            return;
        }

        const overlay = document.createElement("div");

        overlay.setAttribute("data-targetjs-gpu-restore-overlay", "true");

        Object.assign(overlay.style, {
            position: "fixed",
            left: "0px",
            top: "0px",
            width: "100vw",
            height: "100vh",
            pointerEvents: "none",
            zIndex: "2147483647"
        });

        for (const visual of Object.values(visuals)) {
            if (!visual?.bitmap || visual.clipWidth <= 0 || visual.clipHeight <= 0) {
                continue;
            }

            const clip = document.createElement("div");

            Object.assign(clip.style, {
                position: "absolute",
                left: `${visual.clipLeft}px`,
                top: `${visual.clipTop}px`,
                width: `${visual.clipWidth}px`,
                height: `${visual.clipHeight}px`,
                overflow: "hidden"
            });

            const preview = document.createElement("canvas");

            preview.width = visual.bitmap.width;
            preview.height = visual.bitmap.height;

            Object.assign(preview.style, {
                position: "absolute",
                left: `${visual.left - visual.clipLeft}px`,
                top: `${visual.top - visual.clipTop}px`,
                width: `${visual.width}px`,
                height: `${visual.height}px`,
                display: "block"
            });

            preview.getContext("2d").drawImage(visual.bitmap, 0, 0);

            clip.appendChild(preview);
            overlay.appendChild(clip);
        }

        document.body.appendChild(overlay);

        return overlay;
    }

    hideGpuRestoreVisuals() {
        document.querySelector('[data-targetjs-gpu-restore-overlay="true"]')?.remove();
    }
    
    releaseGpuResources(checkpoint) {
        for (const visual of Object.values(checkpoint?.gpuVisuals || {})) {
            visual?.bitmap?.close?.();
        }

        for (const source of Object.values(checkpoint?.explodeSources || {})) {
            source?.close?.();
        }
    }

    has(key = "default", options = {}) {
        return !!this.get(key, options);
    }

    get(key = "default", options = {}) {
        const scopes = this.scopedCheckpoints.get(key);
        if (Object.hasOwn(options, "root")) { return scopes?.get(options.root); }
        if (!scopes?.size) { return this.stateCheckpoints[key]; }
        if (scopes.size > 1 || this.stateCheckpoints[key]) {
            throw new Error("Multiple snapshots use this key. Specify { root }.");
        }
        return scopes.values().next().value;
    }

    toggle(key = "default", options = {}) {
        return this.has(key, options) ? this.restore(key, options) : this.store(key, options);
    }

    clear(key = "default", options = {}) {
        const checkpoint = this.get(key, options);
        if (!checkpoint) { return false; }
        this.releaseGpuResources(checkpoint);
        if (checkpoint.scopeOid !== undefined) {
            const scopes = this.scopedCheckpoints.get(key);
            scopes.delete(options.root ?? scopes.keys().next().value);
            if (!scopes.size) { this.scopedCheckpoints.delete(key); }
        } else {
            delete this.stateCheckpoints[key];
        }
        return true;
    }

    clearAll() {
        for (const checkpoint of Object.values(this.stateCheckpoints)) {
            this.releaseGpuResources(checkpoint);
        }
        for (const scopes of this.scopedCheckpoints.values()) {
            for (const checkpoint of scopes.values()) { this.releaseGpuResources(checkpoint); }
        }
        this.scopedCheckpoints.clear();
        this.stateCheckpoints = Object.create(null);
    }
}

export { StateManager };