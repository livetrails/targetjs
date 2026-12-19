import { TUtil } from "./TUtil.js";
import { tApp, getEvents, getManager, getLocationManager, tRoot } from "./App.js";

/**
 *  It is responsible for scheduling and managing the execution of TargetJ process cycle. 
 *  It tracks execution timing and maintains statistics for each cycle.
 */

const FRAME_BUDGET_MS = 20;

class RunScheduler {
    static domSteps = [
        () => getManager().createDoms(),
        () => getManager().reattachTModels(),
        () => getManager().relocateTModels(),
        () => getManager().renderTModels(),
        () => getManager().fixAsyncStyles(),
        () => getManager().deleteDoms()
    ];

    constructor() {
        this.nextRuns = [];
        this.domProcessing = 0;
        this.runningFlag = false;
        this.runId = '';
        this.runStartTime = undefined;
        this.runDuration = 0;
        this.rerunId = '';
        this.delayProcess = undefined;
        this.resetting = false;
        this.activeStartTime = undefined;
        this.phase = 0;
        this.runningStep = -1;
        this.sliceQueued = false;
        this.slicePending = false;
        this.eventSettlePending = false;
        this.styleFrame = undefined;
        this.swipeQueued = false;
    }

    async resetRuns() {
        this.resetting = true;

        await new Promise(resolve => requestAnimationFrame(resolve));

        this.clearDelayProcess();

        this.nextRuns = [];
        this.domProcessing = 0;
        this.runningFlag = false;
        this.runId = '';
        this.runStartTime = undefined;
        this.runDuration = 0;
        this.rerunId = '';
        this.delayProcess = undefined;
        this.resetting = false;
        this.activeStartTime = undefined;
        this.phase = 0;
        this.runningStep = -1;
        this.sliceQueued = false;
        this.slicePending = false;
        this.eventSettlePending = false;
    }

    scheduleOnlyIfEarlier(delay, runId) {
        if (!tApp.isRunning() || this.resetting) {
            return;
        }

        const effectiveDelay = tApp.throttle === 0 ? Math.max(0, delay ?? 0) : tApp.throttle;

        const requestedTime = TUtil.now() + effectiveDelay;

        const activeTime = this.delayProcess?.runTime ?? Infinity;

        const queuedTime = this.nextRuns.length ? this.nextRuns[0].insertTime + this.nextRuns[0].delay : Infinity;

        if (Math.min(activeTime, queuedTime) <= requestedTime) {
            return;
        }

        this.schedule(delay, runId);
    }

    schedule(delay, runId) {        
        if (!tApp.isRunning() || this.resetting) {
            return;
        }

        const effectiveDelay = (tApp.throttle === 0) ? (delay ?? 0) : tApp.throttle;
        // A touch move can arrive just before paint, while the previous pass
        // is waiting to commit its styles. Drain that pass first, then sample
        // the coalesced move through the usual priority event path.
        if (effectiveDelay === 0 && !this.slicePending &&
                (!this.runningFlag || this.styleFrame !== undefined)) {
            const events = getEvents();
            if (events?.touchCount === 1 && events.currentHandlers?.swipe &&
                    events.eventQueue.at(-1)?.eventType === 'move') {
                if (!this.swipeQueued) {
                    this.swipeQueued = true;
                    queueMicrotask(() => this.runSwipe(runId));
                }
                return;
            }
        }
        const insertTime = TUtil.now();
        this.delayRun(effectiveDelay, runId, insertTime);
    }

    runSwipe(runId) {
        try {
            if (this.resetting || !tApp.isRunning()) { return; }
            if (this.styleFrame !== undefined) {
                cancelAnimationFrame(this.styleFrame);
                this.commitStyles();
            }
        } finally {
            this.swipeQueued = false;
        }
        void this.run(0, runId).finally(() => this.executeNextRun());
    }

    async run(delay, runId) {
        if (!tApp.isRunning() || this.resetting) {
            return;
        }

        if (this.runningFlag) {
            if (!this.rerunId) {
                this.rerunId = `rerun ${runId}`;
            }
            return;
        }

        // A yielded cycle must resume from its slice, not from an unrelated
        // interval/target wake-up. Defer those wake-ups until this cycle ends.
        if (this.slicePending && this.phase !== 0 && !runId.startsWith('slice-')) {
            this.rerunId ||= `rerun ${runId}`;
            return;
        }
        if (this.slicePending) {
            this.slicePending = false;
        }

        // Do not discard requests made while a cycle was suspended. A slice
        // continues the same cycle and needs to preserve its deferred rerun.
        if (this.phase === 0) {
            this.rerunId = '';
        }
        this.runId = runId;
        this.runningFlag = true;
        this.runStartTime = TUtil.now();

        let handedOff = false;
        
        if (tApp.debugLevel === 1) {
            TUtil.log(true)(`Request from: ${runId} delay: ${delay} now:${TUtil.now()} runningStep:${this.runningStep} phase:${this.phase} dom:${this.domProcessing} runs:${this.nextRuns.length} D:${this.delayProcess?.delay} events:${getEvents().eventQueue.length}`);
        } 

        try {
            if (this.phase === 0) {

                const events = getEvents();
                const locationManager = getLocationManager();

                locationManager.priorityBatchStartEpoch = events.capturedEventEpoch;
                const start = TUtil.now();

                for (let i = 0; i < 5; i++) {
                    if (i > 0 && (events.eventQueue.length === 0 || TUtil.now() - start >= 2)) {
                        break;
                    }

                    const capturedEvent = events.captureEvents();

                    if (!capturedEvent) {
                        break;
                    }

                    const type = capturedEvent.eventType;
                    this.eventSettlePending ||= type === 'start' || type === 'end' || type === 'click';

                    const canBatch = locationManager.processPriorityEvents();

                    if (!canBatch) {
                        break;
                    }
                }

                tApp.targetManager.applyTargetValues(tRoot());

                const afterTargets = TUtil.now();

                await getLocationManager().calculateAll();

                const end = TUtil.now();

                if (end - start > 100) {
                    console.log('Slow phase 0', {
                        targetsMs: +(afterTargets - start).toFixed(1),
                        locationMs: +(end - afterTargets).toFixed(1),
                        totalMs: +(end - start).toFixed(1),
                        events: getEvents().eventQueue.length
                    });
                }

                this.phase = 1;
            }

            if (TUtil.now() - this.runStartTime > FRAME_BUDGET_MS) {
                handedOff = true;
                this.requestNextSlice(runId);
                return;
            }

            if (this.phase === 1) {  
                this.runningStep = tApp.manager.analyze();
                this.phase = 2;
            }

            if (TUtil.now() - this.runStartTime > FRAME_BUDGET_MS) {
                handedOff = true;
                this.requestNextSlice(runId);
                return;
            }

            if (this.phase === 2) {
                tApp.events.resetEventsOnTimeout();

                const activatedStep = tApp.manager.analyze();

                if (activatedStep >= 0) {
                    this.runningStep = this.runningStep < 0 ? activatedStep : Math.min(this.runningStep, activatedStep);
                }

                this.phase = 3;
            }

            if (TUtil.now() - this.runStartTime > FRAME_BUDGET_MS) {
                handedOff = true;
                this.requestNextSlice(runId);
                return;
            }

            if (this.phase === 3) {
                if (this.runningStep >= 0) {
                    if (this.domProcessing === 0) {
                        handedOff = true;
                        this.domOperations(this.runningStep);
                    } else if (!this.rerunId) {
                        this.rerunId = `domrun ${runId}`;
                    }
                }
                this.phase = 4;
            }

            this.runDuration = TUtil.now() - this.runStartTime;

            if (this.domProcessing === 0) {
                this.needsRerun();
            }
        } catch (error) {
            this.phase = 0;
            throw error;
        } finally {
            if (!handedOff && this.domProcessing === 0) {
                this.runningFlag = false;
            }
        }
    }

    requestNextSlice(runId) {
        this.slicePending = true;
        this.runningFlag = false;

        if (this.sliceQueued) {
            return;
        }

        this.sliceQueued = true;
        requestAnimationFrame(() => {
            this.sliceQueued = false;
            if (!this.slicePending || this.resetting) {
                return;
            }

            // A continuation belongs to the suspended cycle. Do not enqueue
            // it as a regular wake-up: executeNextRun() coalesces overdue
            // entries and can discard a queued slice in the process.
            // Ordinary wake-ups are still handled by executeNextRun() after
            // the continuation returns.
            void this.run(0, `slice-${runId}`).finally(() => {
                this.executeNextRun();
            });
        });
    }
    
    needsRerun() {
        this.phase = 0;
        this.slicePending = false;
        this.runningFlag = false;
        
        const eventSettlePending = this.eventSettlePending;
        this.eventSettlePending = false;
        
        if (this.rerunId) {
            const id = this.rerunId;
            this.rerunId = '';
            this.schedule(0, `rerun-${id}`);
        } else if (getEvents().eventQueue.length > 0 || eventSettlePending) {
            this.schedule(0, `events-${getEvents().eventQueue.length}`);
        } else {
            const newDelay = this.nextRuns.length > 0 ? this.nextRuns[0].delay - (TUtil.now() - this.nextRuns[0].insertTime) : undefined;
            const manager = getManager();
            const hasImmediateWork = manager.lists.restyle.length > 0 
                    || manager.lists.reasyncStyle.length > 0;
            
            const hasNoDomVisibilityWork = manager.lists.noDomVisibilityTModels.length > 0;

            if (newDelay === undefined ||
                    manager.lists.activeTModels.length > 0 ||
                    manager.lists.updatingTModels.length > 0 ||
                    hasImmediateWork ||
                    hasNoDomVisibilityWork) {

                if (manager.lists.updatingTModels.length > 0) {
                    this.scheduleOnlyIfEarlier(1, `getManager-needsRerun-updatingTModels`);
                    this.executeNextRun();
                    return;
                } else if (manager.lists.activeTModels.length > 0) {
                    const activeTModel = manager.lists.activeTModels.find(tmodel => {
                        return (
                                tmodel.targetExecutionCount === 0 ||
                                tmodel.activeTargetList
                                .filter(target => !tmodel.isScheduledPending(target))
                                .some(target => tmodel.shouldScheduleRun(target))
                                );
                    });
                    if (activeTModel) {
                        const delay = !this.activeStartTime || TUtil.now() - this.activeStartTime > 15 ? 1 : 15;
                        this.activeStartTime = TUtil.now();

                        this.scheduleOnlyIfEarlier(delay, `getManager-needsRerun-${activeTModel.oid}-${activeTModel.activeTargetList}`);
                        this.executeNextRun();
                        return;
                    }
                }
                
                if (hasImmediateWork) {
                    this.scheduleOnlyIfEarlier(1, 'needsRerun-dom-work');
                }if (hasNoDomVisibilityWork) {
                    this.scheduleOnlyIfEarlier(15, "needsRerun-noDomVisibility");
                }
            } 
        }
        
        this.executeNextRun();
    }

    domOperations(runningStep) {
        this.domProcessing = 1;

        if (runningStep === 10) {
            this.domFixStyles();
            return;
        }

        Promise.all(
            RunScheduler.domSteps
                .filter((_, index) => index >= runningStep)
                .map(step => Promise.resolve().then(step))
        ).then(() => {
            if (getManager().lists.restyle.length) {
                this.domFixStyles();
                return;
            }
            
            this.domProcessing = 0;
            this.needsRerun();
        }).catch(() => {
            this.domProcessing = 0;
            this.needsRerun();
        });
    }
    
    domFixStyles() {
        this.domProcessing = 2;

        const events = getEvents();
        if (!tApp.throttle && events?.currentHandlers?.swipe && events.isSwipeEvent?.()) {
            // Finish after phase 3 has returned, before the browser paints.
            queueMicrotask(() => this.commitStyles());
        } else {
            this.styleFrame = requestAnimationFrame(() => this.commitStyles());
        }
    }

    commitStyles() {
        this.styleFrame = undefined;
        try {
            getManager().fixStyles();
        } finally {
            this.domProcessing = 0;
            this.needsRerun();
        }
    }
    
    clearDelayProcess() {
        if (this.delayProcess?.timeoutId) {
            clearTimeout(this.delayProcess.timeoutId);
            this.delayProcess.timeoutId = undefined;
        }

        this.delayProcess = undefined;
    }
    
    setDelayProcess(runId, insertTime, interval, runTime, delay) {
        const delayProcess = {
            runId,
            insertTime,
            runTime,
            interval,
            delay,
            timeoutId: undefined
        };

        const execute = async () => {
            if (this.delayProcess !== delayProcess) {
                return;
            }

            this.clearDelayProcess();

            try {
                await this.run(delay, runId);
            } finally {
                this.executeNextRun();
            }
        };

        this.delayProcess = delayProcess;
        delayProcess.timeoutId = setTimeout(execute, delay);
        
    }

    executeNextRun() {  
        if (this.runningFlag || this.domProcessing > 0) {
            return;
        }
        
        if (this.delayProcess) {
            if (this.nextRuns.length > 0) {
                const nextRun = this.nextRuns[0];
                const nextRunTime = nextRun.insertTime + nextRun.delay;
                if (nextRunTime < this.delayProcess.runTime) {
                    clearTimeout(this.delayProcess.timeoutId);
                    const remaining = Math.max(0, this.delayProcess.runTime - TUtil.now());
                    this.insertRun(this.delayProcess.runId, TUtil.now(), remaining);
                    this.delayProcess = undefined;
                } else {
                    return;
                }
            } else {
                return;
            }
        }
        
        let runToExecute = null;

        while (this.nextRuns.length > 0) {
            const nextRun = this.nextRuns.shift();
            const now = TUtil.now();
            const newDelay = nextRun.delay - (now - nextRun.insertTime);

            if (newDelay <= 0) {
                runToExecute = nextRun;
            } else {
                this.nextRuns.unshift(nextRun);
                break;
            }
        }

        if (runToExecute) {
            this.setDelayProcess(runToExecute.runId, runToExecute.insertTime, runToExecute.delay, TUtil.now(), 0);
        } else if (this.nextRuns.length > 0) {
            const nextValidRun = this.nextRuns.shift();
            const now = TUtil.now();
            const newDelay = Math.max(0, nextValidRun.delay - (now - nextValidRun.insertTime));              

            this.setDelayProcess(nextValidRun.runId, nextValidRun.insertTime, nextValidRun.delay, now + newDelay, newDelay);
        } else {
            this.clearDelayProcess();
        }
    }

    delayRun(delay, runId, insertTime) {
        const runTime = insertTime + delay;

        if (!this.delayProcess) {
            this.setDelayProcess(runId, insertTime, delay, runTime, delay);
        } else if (this.delayProcess.timeoutId && runTime < this.delayProcess.runTime) {
            clearTimeout(this.delayProcess.timeoutId);
            this.insertRun(this.delayProcess.runId, this.delayProcess.insertTime, this.delayProcess.interval);
            this.setDelayProcess(runId, insertTime, delay, runTime, delay);
        } else {
            this.insertRun(runId, insertTime, delay);
        }
    }
    
    insertRun(newRunId, newInsertTime, newDelay) {
        let low = 0, high = this.nextRuns.length;
        while (low < high) {
            const mid = (low + high) >> 1;
            const r = this.nextRuns[mid];

            const diffTime = (r.insertTime + r.delay) - (newInsertTime + newDelay);

            if (diffTime === 0) {
                r.count = (r.count ?? 1) + 1;

                if (r.runId.length < 500) {
                    r.runId += '-' + newRunId;
                } else if (!r.runId.endsWith('-...')) {
                    r.runId += '-...';
                }

                return;
            }

            if (diffTime > 0) {
                high = mid;
            } else {
                low = mid + 1;
            }
        }

        this.nextRuns.splice(low, 0, {
            runId: newRunId,
            insertTime: newInsertTime,
            delay: newDelay
        });
    }
   
    getSnapshot() {
        const now = TUtil.now();
        const runs = [];

        const addRun = run => {
            if (!run) {
                return;
            }

            const runTime = TUtil.isDefined(run.runTime) ? run.runTime: run.insertTime + run.delay;

            runs.push({
                runId: run.runId,
                delay: Math.max(0, runTime - now)
            });
        };

        addRun(this.delayProcess);
        this.nextRuns.forEach(addRun);

        const immediateRuns = runs.filter(run => run.delay === 0);
        const delayedRuns = runs.filter(run => run.delay > 0);

        const result = [];

        if (immediateRuns.length) {
            result.push({
                runId: immediateRuns.map(run => run.runId).join('-'),
                delay: 0
            });
        }

        delayedRuns.forEach(run => {
            result.push(run);
        });

        return result;
    }

    restoreSnapshot(snapshot = []) {
        snapshot.forEach(run => {
            this.schedule(run.delay, `restore-${run.runId}`);
        });
    }    
}

export { RunScheduler };