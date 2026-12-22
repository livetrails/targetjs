import { $Dom } from "./$Dom.js";
import { TModel } from "./TModel.js";
import { EventListener } from "./EventListener.js";
import { LoadingManager } from "./LoadingManager.js";
import { LocationManager } from "./LocationManager.js";
import { BracketGenerator } from "./BracketGenerator.js";
import { PageManager } from "./PageManager.js";
import { StateManager } from "./StateManager.js";
import { TModelManager } from "./TModelManager.js";
import { RunScheduler } from "./RunScheduler.js";
import { TargetManager } from "./TargetManager.js";
import { TargetExecutor } from "./TargetExecutor.js";
import { AnimationManager } from "./AnimationManager.js";
import { TUtil } from "./TUtil.js";
import { DomInit } from "./DomInit.js";
import { SearchUtil } from "./SearchUtil.js";
import { TModelUtil } from "./TModelUtil.js";
import "./ParticleTModel.js";

let tApp;
const queuedAppCalls = [];
let requestStart;
let provideApp;

const AppFn = () => {
    const my = {};

    my.throttle = 0;
    my.debugLevel = 0;
    my.runningFlag = false;
    my.resizeLastUpdate = 0;

    my.init = function() {
        my.$window = new $Dom(window);

        my.loader = new LoadingManager();
        my.pager = new PageManager();
        my.stateManager = new StateManager();
        my.events = new EventListener();
        my.locationManager = new LocationManager();
        my.targetManager = new TargetManager();
        my.animationManager = new AnimationManager();
        my.manager = new TModelManager();
        my.runScheduler = new RunScheduler();

        my.tRootFactory = () => {
            const tmodel = new TModel('tRoot', {
                styling: false,
                domHolder: true,
                screenWidth() {
                    const width = $Dom.getScreenWidth();
                    if (width !== tmodel.val('screenWidth')) {
                        my.resizeLastUpdate = TUtil.now();     
                    }
                    return width;
                },
                screenHeight() {
                    const height = $Dom.getScreenHeight();
                    if (height !== tmodel.val('screenHeight')) {
                        my.resizeLastUpdate = TUtil.now();     
                    }
                    return height;
                },
                initPageDom() {
                    DomInit.initPageDoms(this.$dom);
                    for (const child of queuedAppCalls.splice(0)) { this.addChild(child); }
                }
            });
    
            tmodel.$dom = TModelUtil.getRootDom();
                   
            if (tmodel.$dom.getTagName() !== 'body') {
                tmodel.$dom.attr('data-tj-no-slot', 'true');
            }
            
            tmodel.val('screenWidth', $Dom.getScreenWidth());                
            tmodel.val('screenHeight', $Dom.getScreenHeight());            

            if (my.tRoot) {
                my.tRoot.getChildren().forEach(t => {
                    if (t.val('sourceDom')) {
                        return;
                    }
                    const child = TargetExecutor.createTModel(t.type, t.targets);

                    tmodel.addChild(child);
                });
            }

            return tmodel;
        };

        my.tRoot = my.tRootFactory();

        return my;
    };


    my.start = async function({ skipSchedulerReset = false } = {}) {
        my.runningFlag = false;

        if (!skipSchedulerReset) {
            await my.runScheduler.resetRuns();
        }

        my.animationManager.isShuttingDown = false;

        TargetExecutor.executeDeclarativeTarget(my.tRoot, "screenWidth");
        TargetExecutor.executeDeclarativeTarget(my.tRoot, "screenHeight");

        my.events.detachAll();
        my.events.detachWindowEvents();
        my.events.attachWindowEvents();
        my.events.clearAll();

        my.events.attachEvents(
            Object.values(App.tmodelIdMap).filter(tmodel => tmodel.hasDom() && tmodel.$dom.element.isConnected)
        );

        my.runningFlag = true;
        my.runScheduler.schedule(0, "appStart");

        return my;
    };

    my.stop = async function({ discardState = false } = {}) {
        my.runningFlag = false;

        my.events.detachAll();
        my.events.detachWindowEvents();
        my.events.clearAll();

        await my.animationManager.deleteAll({ discardState });

        if (!discardState) {
            await my.animationManager.flushOneFrame();
        }

        await my.runScheduler.resetRuns();

        // A model can leave the ID map just before stop() cancels the run
        // that would have disposed its subtree. Drain it on this page.
        if (my.manager.deletedTModelRoots.size) {
            my.manager.collectDeletedTModels();
            my.manager.deleteDoms();
        }
        return my;
    };

    my.reset = async function({ discardState = false, skipSchedulerReset = false, preserveCachedModels = false } = {}) {
        if (!discardState) {
            my.manager.getVisibles().forEach(tmodel => {
                if (tmodel.allStyleTargetMap?.size) {
                    for (const [key] of tmodel.allStyleTargetMap) {
                        if (TUtil.isDefined(tmodel.val(key))) {
                            tmodel.addToStyleTargetList(key);
                        }
                    }
                }
            });
        }

        if (!preserveCachedModels) {
            for (const tmodel of Object.values(App.tmodelIdMap)) {
                tmodel.disposeRuntimeDerivedState?.();
            }
        }

        if (!skipSchedulerReset) {
            await my.runScheduler.resetRuns();
        }

        my.manager.clearAll();
        my.locationManager.clear();
        my.loader.clear();
        SearchUtil.clear();
    };

    my.isRunning = function() {
        return my.runningFlag;
    };

    my.find = function(oid) {
        return SearchUtil.find(oid);
    };

    return my;
};

const App = firstChild => {
    if (!firstChild) {
        return;
    }

    const tmodel = firstChild instanceof TModel ? firstChild : TargetExecutor.createTModel("App", firstChild);

    if (!tApp?.tRoot || tApp.initialApp) {
        queuedAppCalls.push(tmodel);
        provideApp?.(tmodel);
        if (document.readyState !== "loading") { requestStart(); }
    } else {
        tApp.tRoot.addChild(tmodel);
    }
    return tmodel;
};

App.unmount = async () => {
    if (!tApp) {
        return;
    }

    // Unmount can arrive before the page script has called App().
    tApp.unmounting = true;
    provideApp?.(null);
    await App.ready;
    await tApp.stop();

    const root = tApp.tRoot;
    const children = root.getChildren();

    children.forEach(child => {
        if (child.val('sourceDom')) {
            DomInit.restoreDomState(child.$dom?.element, child.domState);
            return;
        }

        if (child.$dom?.attr('tgjs')) {     
            root.$dom.removeElement(child.$dom.element); 
        }
    });

    root.allChildrenList = [];
    root.allChildrenMap = {};

    root.clearUpdatingChildren();
    root.clearActiveChildren();
    root.clearAnimatingChildren();
    
    await tApp.reset();
    tApp.pager.dispose();
    tApp.stateManager.clearAll();
    tApp.loader.clearAll();
    BracketGenerator.reset();

    App.oids = {};
    App.tmodelIdMap = {};
    tApp = undefined;
    queuedAppCalls.length = 0;
    prepareStartup();
};

App.oids = {};
App.tmodelIdMap = {};

App.getOid = type => {
    const oids = App.oids;
    const num = oids[type] ?? 0;
    oids[type] = num + 1;

    const base = /\d_*$/.test(type) ? `${type}_` : type;
    const oid = num > 0 || base.endsWith('_') ? `${base}${num}` : base;

    return { oid, num };
};

const isRunning = () => tApp ? tApp.runningFlag : false;
const tRoot = () => tApp?.tRoot;
const getEvents = () => tApp?.events;
const getPager = () => tApp?.pager;
const getLoader = () => tApp?.loader;
const fetch = (tmodel, url, query, cacheId) => tApp?.loader?.fetch(tmodel, url, query, cacheId);
const fetchImage = (tmodel, src, cacheId) => tApp?.loader?.fetchImage(tmodel, src, cacheId);
const getManager = () => tApp?.manager;
const getTargetManager = () => tApp?.targetManager;
const getAnimationManager = () => tApp?.animationManager;
const getRunScheduler = () => tApp?.runScheduler;
const getLocationManager = () => tApp?.locationManager;
const getScreenWidth = () => tApp?.tRoot?.val('screenWidth') ?? 0;
const getScreenHeight = () => tApp?.tRoot?.val('screenHeight') ?? 0;
const getVisibles = () => tApp?.manager?.getVisibles();
const getResizeLastUpdate = () => tApp?.resizeLastUpdate;
const state = () => {
    const manager = tApp?.stateManager;

    if (!manager) {
        throw new Error("TargetJS state manager is not initialized.");
    }

    return manager;
};
const getTModelById = id => App.tmodelIdMap[id];
const getDomTModelById = id => {
    const tmodel = App.tmodelIdMap[id];
    return tmodel && tmodel.targets['sourceDom'] ? tmodel : undefined;
};

if (typeof window !== "undefined") {
    window.t = window.t || getTModelById;
}

async function runApp() {
    await TUtil.initWebGpu();
    tApp = AppFn();
    tApp.init();

    // Only an embedded snapshot needs to wait for the first App() definition.
    // Normal pages can start even when the DOM supplies all their models.
    tApp.initialApp = queuedAppCalls[0] ?? new Promise(resolve => { provideApp = resolve; });
    let resumed;
    try {
        resumed = await state().restore();
    } finally {
        provideApp = undefined;
        tApp.initialApp = undefined;
    }
    if (resumed) {
        // The first model was adopted by restore(). Attach any later calls once.
        queuedAppCalls.shift();
        for (const child of queuedAppCalls.splice(0)) { tApp.tRoot.addChild(child); }
    } else if (!tApp.unmounting) {
        await tApp.start();
    }
    return resumed;
}

// Resolving the same promise twice is harmless when both DOMContentLoaded
// and App() request startup. Run after the current imports finish evaluating.
function prepareStartup() {
    App.ready = new Promise(resolve => { requestStart = resolve; }).then(runApp);
}

prepareStartup();
if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", requestStart, { once: true });
    } else {
        requestStart();
    }
}

export {
    tApp,
    App,
    tRoot,
    isRunning,
    getEvents,
    getPager,
    state,
    getLoader,
    fetch,
    fetchImage,
    getManager,
    getTargetManager,
    getAnimationManager,
    getRunScheduler,
    getLocationManager,
    getScreenWidth,
    getScreenHeight,
    getVisibles,
    getResizeLastUpdate,
    getTModelById,
    getDomTModelById
};