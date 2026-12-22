import { TUtil } from "./TUtil.js";
import { tApp, App, getLocationManager, getEvents, getRunScheduler } from "./App.js";
import { DomInit } from "./DomInit.js";
import { StateSnapshot } from "./StateSnapshot.js";
import { TModelUtil } from "./TModelUtil.js";

/**
 * It enables opening new pages and managing history. It also provide page caching.
 * It is used to provide a single page app experience.
 */
class PageManager {
    constructor() {
        this.currentLink = TUtil.getFullLink(document.URL);
        this.pageCache = new Map();        
        this.initHistory();
    }
    
    initHistory() {
        if ("scrollRestoration" in history) {
            history.scrollRestoration = "manual";
        }

        const st = history.state;

        if (!st || (!st.link && !st.browserUrl)) {
            history.replaceState({ link: this.currentLink }, "", this.currentLink);
        }
    }
    
    initPage(html) {
        tApp.tRoot.$dom.outerHTML(html);
        tApp.tRoot.$dom = TModelUtil.getRootDom();
        if (tApp.tRoot.$dom.getTagName() !== 'body') {
            tApp.tRoot.$dom.attr('data-tj-no-slot', 'true');
        }

        DomInit.initPageDoms(tApp.tRoot.$dom);
    }

    async openLinkFromHistory(state) {
        const link = state.link || state.browserUrl;
        
        if (!link) {
            return;
        }

        if (state.browserUrl) {
            history.replaceState({ link }, "", link);
        }

        await this.openLink(link, false);
    }
    
    onPageClose() {        
        tApp.resizeLastUpdate = TUtil.now();
        getEvents().resizeRoot();
        tApp.manager.getAvailableDoms().forEach(tmodel => {
            getLocationManager().runEventTargets(tmodel, ['onPageClose']);             
        });          
    }

    openLink(link, updateHistory = true) {
        // Stop, cache and restore belong to one transition. Check currentLink
        // only when this request reaches the front (A -> B -> A is valid).
        const navigate = () => this.navigate(link, updateHistory);
        const result = this.navigation ? this.navigation.then(navigate, navigate) : navigate();
        this.navigation = result;
        return result;
    }

    async navigate(link, updateHistory) {
        link = TUtil.getFullLink(link);

        if (link === this.currentLink) {
            return;
        }

        await this.storePage(this.currentLink);

        if (updateHistory) {
            history.pushState({ link }, "", link);
        }

        this.currentLink = link;

        if (this.pageCache.has(link)) {
            await this.restorePage(link);
            return;
        }

        // Application was already stopped and reset by storePage().
        tApp.tRoot.$dom.innerHTML("");

        App.oids = {};
        App.tmodelIdMap = {};

        tApp.tRoot = tApp.tRootFactory();

        await tApp.start({ skipSchedulerReset: true });

        getRunScheduler().schedule(0, "pagemanager-processOpenLink");
    }  
    
    back() {
        return history.back();
    }
    
    getStateKey(link) {
        return `page:${TUtil.getFullLink(link)}`;
    }

    async storePage(link) {
        link = TUtil.getFullLink(link);

        const runSnapshot = getRunScheduler().getSnapshot();

        const gpuHosts = new Map();
        for (const model of Object.values(App.tmodelIdMap)) {
            if (model.particleRuntime) {
                model.particleRuntime.pauseForVisibility();
                gpuHosts.set(model, model.particleRenderer.explodeSourceCanvas);
            }
        }
        const loading = tApp.loader.suspendPage();

        await tApp.stop();
        getLocationManager().cancelCurrentCalculation();

        this.onPageClose();

        const page = TModelUtil.getPageDom();
        this.pageCache.set(link, {
            html: page.innerHTML(),
            domState: TModelUtil.captureDomState(page),
            gpuHosts,
            loading,
            tRoot: tApp.tRoot,
            oids: { ...App.oids },
            tmodelIdMap: { ...App.tmodelIdMap },
            visibleOidMap: { ...tApp.manager.visibleOidMap },
            scrollLeft: window.scrollX,
            scrollTop: window.scrollY,
            runSnapshot
        });

        await tApp.reset({
            preserveCachedModels: true,
            skipSchedulerReset: true
        });
    }

    dispose() {
        for (const page of this.pageCache.values()) {
            // A restored page can still have an entry. The app resets
            // the current tree separately, including its GPU hosts.
            if (page.tRoot === tApp.tRoot) { continue; }
            for (const host of page.gpuHosts.keys()) {
                host.disposeRuntimeDerivedState();
            }
            tApp.loader.discardRequests(page.loading);
        }
        this.pageCache.clear();
    }

    async restorePage(link) {
        const cached = this.pageCache.get(TUtil.getFullLink(link));

        if (!cached) {
            return false;
        }

        tApp.tRoot = cached.tRoot;
        App.oids = { ...cached.oids };
        App.tmodelIdMap = { ...cached.tmodelIdMap };

        const page = TModelUtil.getPageDom();
        page.innerHTML(cached.html);
        TModelUtil.restoreMountedDom(page, cached.domState);
        tApp.tRoot.$dom = TModelUtil.getRootDom();

        const visibles = Object.values(cached.visibleOidMap);
        const newVisibles = DomInit.initCacheDoms(visibles);
        
        visibles.forEach(tmodel => {
            tmodel.visibilityStatus = undefined;
        });

        tApp.manager.visibleOidMap = { ...cached.visibleOidMap };

        newVisibles.forEach(tmodel => {
            tApp.manager.visibleOidMap[tmodel.oid] = tmodel;
        });

        const restored = [...new Set([...visibles, ...newVisibles])];

        tApp.manager.activatePendingTargetsAfterDom(restored);

        await TModelUtil.restoreScroll(cached);
        await TModelUtil.restoreDomInteractionState(page, cached.domState);

        // HTML recreates canvas elements, not their WebGPU contexts. Remount
        // the live renderers even on static pages with no pending frames.
        if (cached.gpuHosts.size) {
            StateSnapshot.removeStaleGpuLayers(tApp.tRoot.$dom.getElement());
            // Device recovery skips detached pages. A replacement renderer
            // can initialize only now that its host is connected again.
            for (const [host, source] of cached.gpuHosts) {
                const renderer = host.particleRenderer;
                if (!renderer.device && host.hasGpuPresentation() && host.hasDom()) {
                    await renderer.resumePresentation(source);
                }
            }
        }

        tApp.tRoot.markLayoutDirty("pageCacheRestore");

        await tApp.start({ skipSchedulerReset: true });

        getRunScheduler().restoreSnapshot(cached.runSnapshot);
        for (const host of cached.gpuHosts.keys()) {
            host.particleRuntime.resumeForVisibility();
            host.requestParticleRender();
        }
        tApp.loader.resumePage(cached.loading);

        return true;
    }

}

export { PageManager };