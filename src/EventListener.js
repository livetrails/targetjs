import { $Dom } from "./$Dom.js";
import { SearchUtil } from "./SearchUtil.js";
import { TUtil } from "./TUtil.js";
import { TargetData } from "./TargetData.js";
import { TargetExecutor } from "./TargetExecutor.js";
import { tApp, getRunScheduler, getManager, tRoot, getLocationManager } from "./App.js";

/**
 * It provides a central place to manage all events. 
 */
class EventListener {
    static MAX_EVENT_QUEUE_SIZE = 10;
    static MAX_EVENT_TYPE_CAPACITY = 2;
    static CLICK_MOVE_THRESHOLD = 10;

    constructor() {
         this.$document = new $Dom(document);

        this.currentTouch = {
            deltaY: 0,
            deltaX: 0,
            prevDeltaX: 0,
            prevDeltaY: 0,
            pinchDelta: 0,
            key: '',
            manualMomentumFlag: false,
            orientation: 'none',
            dir: '',
            source: ''
        };
        
        this.lastEvent = undefined;

        this.touchTimeStamp = 0;

        this.cursor = { x: 0, y: 0 };
        this.start0 = undefined;
        this.start1 = undefined;
        this.end0 = undefined;
        this.end1 = undefined;
        this.gestureOwner = undefined;
        this.touchCount = 0;
        this.canFindHandlers = true;
        
        this.swipeStartX = 0;
        this.swipeStartY = 0;
        
        this.currentEventName = '';
        this.currentEventType = '';
        this.currentEventTModel = undefined;
        this.currentOriginalEvent = undefined;
        this.currentKey = '';
        
        this.currentHandlers = {
            gestureTarget: null,
            touch: null,
            click: null,
            scrollLeft: null,
            scrollTop: null,
            swipe: null,
            pinch: null,
            focus: null,
            justFocused: null,
            blur: null,
            leave: null,
            enter: null,
            start: null,
            endCandidate: null,
            end: null,
            hover: null
        };
        
        this.eventQueue = [];
        this.priorityEventTModels = new Set();
        this.capturedEventEpoch = 0;
        
        this.attachedEventMap = {};
        this.eventTargetMap = {};
              
        this.allEvents = {};
        
        this.windowScrollX = window.scrollX | 0;
        this.windowScrollY = window.scrollY | 0;
        
        this.containerScrollEnds = new Map();
        
        this.scrollEndTimeStamp = {
            x: 0,
            y: 0
        };
        
        this.windowEpoch = 0;
        this.eventEpoch = 0;

        Object.values(TargetData.events).forEach(group => {
            Object.assign(this.allEvents, group);
        });     
        
        this.hovered = new Set();

        this.bindedHandleWindowEvent = this.handleWindowEvent.bind(this);
        this.bindedHandleEvent = this.handleEvent.bind(this);
        this.bindedParentHandleEvent = this.handleDocEvent.bind(this);
        
        this.maxPointerMoveDistance = 0;
    }

    detachWindowEvents() {
        Object.keys(TargetData.events.windowEvents).forEach(key => {
            tApp.$window.detachEvent(key, this.bindedHandleWindowEvent);
        });
    }
    
    attachWindowEvents() {
        Object.keys(TargetData.events.windowEvents).forEach(key => {
            tApp.$window.addEvent(key, this.bindedHandleWindowEvent);
        });
    }
    
    detachDocumentEvents(groupName) {
      const group = TargetData.events[groupName];
      Object.keys(group).forEach(type => {
        const spec = group[type];
        this.$document.detachEvent(type, this.bindedParentHandleEvent, spec.capture);
      });
    }

    attachDocumentEvents(groupName) {
        const group = TargetData.events[groupName];
        Object.keys(group).forEach(type => {
            const spec = group[type];
            this.$document.addEvent(type, this.bindedParentHandleEvent, spec.capture, spec.passive);
        });
    }
    
    attachEvents(tmodels) {
        const isScrollable = value => typeof value === 'string' && value.split(/\s+/).some(mode => mode === 'scroll' || mode === 'auto');

        for (const tmodel of tmodels) {
            const overflow = tmodel.val('overflow');
            const overflowX = tmodel.val('overflowX');
            const overflowY = tmodel.val('overflowY');

            if (tmodel.hasDom() &&
                (isScrollable(overflow) || isScrollable(overflowX) || isScrollable(overflowY))) {

                this.attachTargetEvents(tmodel, 'onContainerScroll', true);
            }

            for (const [targetName] of tmodel.externalEventMap ?? []) {
                this.attachTargetEvents(tmodel, targetName, true);
            }
        }
    }

    attachTargetEvents(tmodel, targetName, force) {
        const targetKey = `${tmodel.oid} ${targetName}`;
        
        const events = TargetData.targetToEventsMapping[targetName];
        if (!events || !Array.isArray(events) || events.length === 0) {         
            return undefined;
        }
        
        events.forEach(eventName => {
            
            const eventMap = TargetData.events[eventName];

            if (!eventMap) {
                return undefined;
            }
            
            const hasPointer = typeof window !== 'undefined' && !!window.PointerEvent;
         
            Object.keys(eventMap).forEach(key => {
                if (hasPointer && key.startsWith('mouse')) {
                    return;
                }
                                
                const eventSpec = eventMap[key];
                const isWindow = !!eventSpec.windowEvent;
                const $dom = isWindow ? tApp.$window : (tmodel.hasDom() ? tmodel.$dom : null);
                
                if (!$dom) {
                    return false;
                }

                const attachMarkerKey = `${targetKey} ${isWindow ? 'win' : 'dom'}`;
                const alreadyMarked = this.eventTargetMap[attachMarkerKey] === $dom;
                const attachedKey = `${tmodel.oid} ${key} ${isWindow ? 'win' : 'dom'}`;
                
                const alreadyAttached = this.attachedEventMap[attachedKey] && this.attachedEventMap[attachedKey].$dom === $dom;
                                
                if (force || !alreadyMarked || !alreadyAttached) {                    
                    $dom.detachEvent(key, this.bindedHandleEvent, eventSpec.capture);
                    $dom.addEvent(key, this.bindedHandleEvent, eventSpec.capture, eventSpec.passive);
                    this.eventTargetMap[attachMarkerKey] = $dom;
                    this.attachedEventMap[attachedKey] = { $dom, event: key, capture: !!eventSpec.capture };
                }
            }); 
        });
    }

    detachScope({ members, ids }) {
        // Listener keys end in "event dom" or "event win". A window
        // listener is shared by all models registered for the same event.
        const matches = key => ids.has(key.slice(0, key.lastIndexOf(' ', key.lastIndexOf(' ') - 1)));
        const retained = new Set();
        const removed = new Map();
        for (const [key, entry] of Object.entries(this.attachedEventMap)) {
            const { $dom, event, capture } = entry;
            const win = key.endsWith(" win");
            if (!matches(key)) {
                if (win) { retained.add(event); }
                continue;
            }
            if (win) { removed.set(event, entry); }
            else { $dom.detachEvent(event, this.bindedHandleEvent, capture); }
            delete this.attachedEventMap[key];
        }
        for (const [event, { $dom, capture }] of removed) {
            if (!retained.has(event)) { $dom.detachEvent(event, this.bindedHandleEvent, capture); }
        }
        for (const key of Object.keys(this.eventTargetMap)) {
            if (matches(key)) { delete this.eventTargetMap[key]; }
        }

        if (members.has(this.currentHandlers.gestureTarget)) {
            this.releaseGesture();
            this.clearStart();
            this.clearTouch();
            this.canFindHandlers = true;
        }
        for (const [name, model] of Object.entries(this.currentHandlers)) {
            if (members.has(model)) { this.currentHandlers[name] = null; }
        }
        for (const model of members) {
            this.hovered.delete(model.oid);
            this.priorityEventTModels.delete(model);
            const pending = this.containerScrollEnds.get(model);
            if (pending) {
                clearTimeout(pending.timer);
                this.containerScrollEnds.delete(model);
            }
        }
        this.eventQueue = this.eventQueue.filter(event => !members.has(event.tmodel));
        if (members.has(this.lastEvent?.tmodel)) { this.lastEvent = undefined; }
        if (members.has(this.currentEventTModel)) {
            this.currentEventTModel = undefined;
            this.currentOriginalEvent = undefined;
        }
    }

    detachAll() {
        for (const k of Object.keys(this.attachedEventMap)) {
            const {$dom, event, capture} = this.attachedEventMap[k];
            if ($dom.exists()) {
                $dom.detachEvent(event, this.bindedHandleEvent, capture);
            }
        }
        this.attachedEventMap = {};
        this.eventTargetMap = {};
    }
    
    resetEventsOnTimeout() {
        const hasPendingScroll = this.scrollEndTimeStamp.x > 0 || this.scrollEndTimeStamp.y > 0 ||
                this.currentTouch.pinchDelta !== 0;

        if (!hasPendingScroll) {
            return;
        }

        if (this.touchCount > 0) {
            return;
        }
        
        const now = TUtil.now();

        const diff = Math.max(this.scrollEndTimeStamp.x - now, this.scrollEndTimeStamp.y - now);

        if (diff > 100) {
            this.currentTouch.deltaY *= 0.95;
            this.currentTouch.deltaX *= 0.95;
            this.currentTouch.pinchDelta *= 0.95;

            if (Math.abs(this.currentTouch.deltaY) < 0.1) {
                this.currentTouch.deltaY = 0;
            }
            if (Math.abs(this.currentTouch.deltaX) < 0.1) {
                this.currentTouch.deltaX = 0;
            }
            if (Math.abs(this.currentTouch.pinchDelta) < 0.1) {
                this.currentTouch.pinchDelta = 0;
            }
        }

        if (diff <= 0) {
            this.currentTouch.deltaY = 0;
            this.currentTouch.deltaX = 0;
            this.currentTouch.pinchDelta = 0;
        }

        if (!this.currentTouch.deltaX && this.scrollEndTimeStamp.x && now >= this.scrollEndTimeStamp.x) {
            this.scrollEndTimeStamp.x = 0;
            this.queueScrollEndEvent('x', this.currentHandlers.scrollLeft);
        }

        if (!this.currentTouch.deltaY && this.scrollEndTimeStamp.y && now >= this.scrollEndTimeStamp.y) {
            this.queueScrollEndEvent('y', this.currentHandlers.scrollTop);
            this.scrollEndTimeStamp.y = 0;
        }
 
        getRunScheduler().schedule(10, 'scroll decay');
        
    }
    
    findEventHandlers({ tmodel, eventType }) {
        let clickHandler;
        let swipeHandler;
        let scrollLeftHandler;
        let scrollTopHandler;
        let pinchHandler;
        let focusHandler;
        let enterHandler;
        let leaveHandler;
        let startHandler;
        let endHandler;

        if (tmodel) {
            clickHandler = SearchUtil.findFirstClickHandler(tmodel);
            swipeHandler = SearchUtil.findFirstSwipeHandler(tmodel);
            startHandler = SearchUtil.findFirstStartHandler(tmodel);
            endHandler = SearchUtil.findFirstEndHandler(tmodel);

            enterHandler = SearchUtil.findFirstEnterHandler(tmodel);
            leaveHandler = SearchUtil.findFirstLeaveHandler(tmodel);

            scrollLeftHandler = SearchUtil.findFirstScrollLeftHandler(tmodel, eventType);

            scrollTopHandler = SearchUtil.findFirstScrollTopHandler(tmodel, eventType);

            pinchHandler = SearchUtil.findFirstPinchHandler(tmodel);

            focusHandler = $Dom.hasFocus(tmodel) ? tmodel : this.currentHandlers.focus;
        }

        if (this.currentHandlers.scrollLeft !== scrollLeftHandler || this.currentHandlers.scrollTop !== scrollTopHandler) {
            this.clearTouch();
        }

        if (this.currentHandlers.focus !== focusHandler) {
            this.currentHandlers.justFocused = focusHandler;
            this.currentHandlers.blur = this.currentHandlers.focus;
        }

        this.currentHandlers.hover = tmodel?.canHandleEvent('onHover') ? tmodel : undefined;

        this.currentHandlers.click = clickHandler;
        this.currentHandlers.swipe = swipeHandler;
        this.currentHandlers.start = startHandler;
        this.currentHandlers.endCandidate = endHandler;
        this.currentHandlers.scrollLeft = scrollLeftHandler;
        this.currentHandlers.scrollTop = scrollTopHandler;
        this.currentHandlers.pinch = pinchHandler;
        this.currentHandlers.focus = focusHandler;
        this.currentHandlers.enter = enterHandler;
        this.currentHandlers.leave = leaveHandler;
    }

    captureEvents() {
        this.currentTouch.prevDeltaX = 0;
        this.currentTouch.prevDeltaY = 0;
        
        this.currentHandlers.enter = undefined;
        this.currentHandlers.leave = undefined;
        this.currentHandlers.justFocused = undefined;
        this.currentHandlers.blur = undefined;
        this.currentHandlers.end = undefined;    
        this.currentKey = this.currentTouch.key;
        
        if (this.eventQueue.length === 0) {
            this.priorityEventTModels.clear();
            this.currentEventName = '';
            this.currentEventType = '';
            this.currentEventTModel = undefined;
            this.currentOriginalEvent = undefined;
            this.currentKey = '';
            return;
        }
                
        const lastEvent = this.eventQueue.shift();
        
        if (lastEvent.eventType === 'key' || lastEvent.eventType === 'keydown') {
            this.currentKey = lastEvent.originalEvent?.which || lastEvent.originalEvent?.keyCode || '';
        }

        if (this.canFindHandlers && !lastEvent.synthetic) {
            this.findEventHandlers(lastEvent);
        }
        
        if (lastEvent.eventType === 'end') {
            this.currentHandlers.end = this.currentHandlers.endCandidate;

            this.currentHandlers.start = undefined;
            this.currentHandlers.endCandidate = undefined;
        }

       this.currentEventName = lastEvent.eventName;
       this.currentEventType = lastEvent.eventType;

       this.currentEventTModel = lastEvent.tmodel;
       this.currentOriginalEvent = lastEvent.originalEvent;
       this.currentTouch.key = '';

       this.priorityEventTModels.clear();
       this.capturedEventEpoch++;
       this.markCapturedEventDirty(lastEvent);

       if (lastEvent.eventType === 'end' || lastEvent.eventType === 'click') {
           this.canFindHandlers = true;
       }
       
       return lastEvent;
   }
    
    markCapturedEventDirty(lastEvent) {
        const mark = (tmodel, reason) => {
            if (!tmodel) {
                return;
            }

            tmodel.markEventDirty();
            tmodel.markLayoutDirty(reason);
            if (lastEvent.eventType !== 'popstate' && tmodel.externalEventMap?.size) {
                this.priorityEventTModels.add(tmodel);
            }
        };

        mark(lastEvent.tmodel, `${lastEvent.eventType}-event`);

        switch (lastEvent.eventType) {
            case "click":
                mark(this.currentHandlers.click, "click-event");
                break;

            case "start":
                mark(this.currentHandlers.start, "start-event");
                break;

            case "end":
                mark(this.currentHandlers.end, "end-event");
                break;

            case "move":
                mark(this.currentHandlers.swipe, "swipe-event");
                mark(this.currentHandlers.scrollLeft, "scrollleft-event");
                mark(this.currentHandlers.scrollTop, "scrolltop-event");
                mark(this.currentHandlers.pinch, "pinch-event");
                mark(this.currentHandlers.hover, "hover-event");
                break;
            case "key":
            case "keydown":
                mark(this.currentHandlers.focus, "key-event");
                break;
            case "popstate":
                for (const tmodel of Object.values(getManager().visibleOidMap)) {
                    if (tmodel.externalEventMap?.has("onPopState")) {
                        mark(tmodel, "popstate-event");
                    }
                }
            break;
        }

        // Focus/enter/leave can change as a result of an input event.
        if (lastEvent.eventType !== 'popstate') {
            mark(this.currentHandlers.justFocused, 'focus-event');
            mark(this.currentHandlers.blur, 'blur-event');
            mark(this.currentHandlers.enter, 'enter-event');
            mark(this.currentHandlers.leave, 'leave-event');
        }
    }
    
    handleDocEvent(event) {
        this.handleEvent(event, true, false);
    }
    
    handleWindowEvent(event) {
        this.handleEvent(event, false, true);
    }
    
    claimGesture(event, inputType) {
        this.gestureOwner = { inputType, pointerId: event.pointerId, pointerType: event.pointerType };
        if (inputType === 'touch') {
            // A second finger can land outside the element that owns the gesture.
            this.$document.addEvent('touchstart', this.bindedParentHandleEvent, true);
        }
    }

    // Keep the original handlers when contacts join or leave. The next move
    // measures displacement from the new finger or span, not the previous pair.
    resetGestureContacts(event) {
        this.clearEnd();
        this.clearTouch();
        this.touchCount = this.countTouches(event) || 1;
        this.start0 = this.getTouch(event);
        this.start1 = this.touchCount > 1 ? this.getTouch(event, 1) : undefined;
        this.cursor.x = this.start0.x;
        this.cursor.y = this.start0.y;
        this.swipeStartX = this.start0.x - (this.currentHandlers.swipe?.getX() ?? 0);
        this.swipeStartY = this.start0.y - (this.currentHandlers.swipe?.getY() ?? 0);
        if (this.touchCount > 1) {
            this.maxPointerMoveDistance = EventListener.CLICK_MOVE_THRESHOLD;
        }
    }

    releaseGesture() {
        if (this.gestureOwner) {
            this.detachDocumentEvents('documentDragEvents');
            this.$document.detachEvent('touchstart', this.bindedParentHandleEvent, true);
            this.gestureOwner = undefined;
            this.currentHandlers.gestureTarget = undefined;
        }
        this.touchCount = 0;
        this.clearEnd();
    }

    shouldProcessEvent(event, { inputType, eventType, eventName }) {
        const owner = this.gestureOwner;
        if (!owner || eventName === 'blur') {
            return true;
        }

        // Wheel and compatibility clicks share the cursor/deltas with drags.
        if (eventType === 'wheel' || eventType === 'click') {
            return false;
        }
        if (eventType !== 'start' && eventType !== 'move' && eventType !== 'end' && eventType !== 'cancel') {
            return true;
        }

        // Some browsers send pointerdown before touchstart. Promote that
        // touch pointer once the browser supplies the full list of contacts.
        if (eventName === 'touchstart' && owner.pointerType === 'touch') {
            this.claimGesture(event, inputType);
        } else if (inputType !== owner.inputType) {
            return false;
        }
        if (inputType === 'pointer' && (event.pointerId !== owner.pointerId || event.pointerType !== owner.pointerType)) {
            return false;
        }

        if (inputType === 'touch' && eventType !== 'move' && this.countTouches(event) > 0) {
            if (event.cancelable && this.preventDefault(this.currentHandlers.gestureTarget, eventName)) {
                event.preventDefault();
            }
            this.resetGestureContacts(event);
            event.stopPropagation();
            return false;
        }
        return eventType !== 'start';
    }

    handleEvent(event, isDocEvent, isWindowEvent) {
        if (!event) {
            return;
        }

        const { type: originalName } = event;
        const missedRelease = (originalName === 'pointermove' || originalName === 'mousemove') &&
            event.pointerType !== 'touch' && this.touchCount > 0 && event.buttons === 0;

        const normalizedName = missedRelease ? (originalName === 'pointermove' ? 'pointerup' : 'mouseup') : originalName;

        const eventItem = this.allEvents[normalizedName];
                                       
        if (!eventItem || !this.shouldProcessEvent(event, eventItem)) {
            return;
        }
              
        let { eventName, inputType, eventType, order: eventOrder, queue, rateLimit } = eventItem;
        
        if (eventName === 'mousedown' && event.button !== 0) {
            return;
        }           
           
        const now = TUtil.now();
                
        let tmodel;
        if (this.gestureOwner && (eventType === 'move' || eventType === 'end' || eventType === 'cancel')) {
            tmodel = this.currentHandlers.gestureTarget;
        } else {
            tmodel = this.getTModelFromEvent(event);
        } 
                      
        const newEvent = { eventName, eventItem, eventType, originalName, tmodel, originalEvent: event, timeStamp: now };

        if (this.lastEvent?.eventItem) {
            const { eventItem: lastEventItem, timeStamp: lastTimeStamp } = this.lastEvent;
            const rate = now - lastTimeStamp;
           
            const isTerminal = (eventType === 'end' || eventType === 'cancel' || eventType === 'start');

            // Gesture input is already filtered by owner. Only use the time
            // window for unowned events such as hover.
            const isDuplicateInput = !this.gestureOwner && eventType === lastEventItem.eventType && rate < 60 &&
                inputType && lastEventItem.inputType && lastEventItem.inputType !== inputType &&
                eventOrder > lastEventItem.order;

            if (!isTerminal && isDuplicateInput) {
                return;
            }
            if (this.eventQueue.length > EventListener.MAX_EVENT_QUEUE_SIZE && rateLimit > 0 && rate < rateLimit) {
                let capacity = 0;
                for (let i = this.eventQueue.length - 1; i >= 0; i--) {
                    const queuedEvent = this.eventQueue[i];
                    if (queuedEvent.eventItem?.eventType === eventType) {
                        if (++capacity > EventListener.MAX_EVENT_TYPE_CAPACITY) {
                            if (this.preventDefault(tmodel, eventName)) {
                                event.preventDefault();
                                event.stopPropagation();
                            }                              
                            return;
                        }
                    } else {
                        break;
                    }
                }
            }
        }
                
        this.eventEpoch++;
        tmodel?.markEventDirty();
        tmodel?.markLayoutDirty('event');
                 
        this.lastEvent = newEvent;
                                      
        if (queue) {
            const lastQueued = this.eventQueue.at(-1);

            if (eventType === 'move' &&
                lastQueued?.eventType === 'move' &&
                lastQueued.originalName === originalName &&
                lastQueued.tmodel === tmodel) {

                this.eventQueue[this.eventQueue.length - 1] = newEvent;
            } else {
                this.eventQueue.push(newEvent);
            }
        }

        let touch; 
                               
        switch (eventName) {
            case 'mousedown':
            case 'touchstart':
                this.claimGesture(event, inputType);
                this.maxPointerMoveDistance = 0;
                this.eventQueue.length = 0;
                this.eventQueue.push(this.lastEvent);

                if (this.preventDefault(tmodel, eventName) && event.cancelable) {
                    event.preventDefault();
                }

                this.currentHandlers.gestureTarget = tmodel;
                this.findEventHandlers(newEvent);
                this.canFindHandlers = false;
                this.resetGestureContacts(event);
                event.stopPropagation();

                this.attachDocumentEvents('documentDragEvents');
                break;

            case 'mousemove':   
            case 'touchmove': {
                touch = this.getTouch(event);

                this.cursor.x = touch.x;
                this.cursor.y = touch.y;
                if (this.preventDefault(tmodel, eventName) && event.cancelable) {
                    event.preventDefault();
                }
                
                if (this.touchCount > 0) {
                    this.scrollEndTimeStamp.x = 0;
                    this.scrollEndTimeStamp.y = 0;
                    
                    this.move(event);
                    event.stopPropagation();
                    
                    this.currentHandlers.swipe?.markLayoutDirty('swipe-event');
                    
                } else if (this.isCurrentSource('wheel')) {
                    this.clearTouch();                    
                }
                break;
            }
            case 'mouseup':
            case 'touchend':
                if (this.preventDefault(tmodel, eventName) && event.cancelable) {
                    event.preventDefault();
                }
                
                this.end(event);
                this.releaseGesture();
                event.stopPropagation();
                break;                             
                
            case 'click': {
                if (this.preventDefault(tmodel, eventName)) {
                    event.preventDefault();
                }

                this.end0 = this.getTouch(event);

                const clickHandler = SearchUtil.findFirstClickHandler(tmodel);

                const canAcceptClick = !this.start0 || (clickHandler === this.currentHandlers.click && this.maxPointerMoveDistance < EventListener.CLICK_MOVE_THRESHOLD);
                
                if (clickHandler && canAcceptClick) {
                    this.eventQueue.length = 0;
                    this.eventQueue.push({eventName, eventItem, eventType, originalName, tmodel, originalEvent: event, timeStamp: now });
                }

                this.clearEnd();
                this.clearStart();
                this.maxPointerMoveDistance = 0;
                event.stopPropagation();
                break;
            } 

            case 'wheel':
                if (this.preventDefault(tmodel, eventName)) {
                    event.preventDefault();
                    event.stopPropagation();
                }
                this.wheel(event);
                break;

            case 'mouseleave':
                if (isDocEvent && this.touchCount > 0) {
                    touch = this.getTouch(event);
                    this.cursor.x = touch.x;
                    this.cursor.y = touch.y;
                    this.end(event);
                    this.releaseGesture();
                    this.canFindHandlers = true;
                    event.stopPropagation();
                }
                break;

            case 'blur':
            case 'mousecancel':
            case 'touchcancel':
                if (!this.gestureOwner) {
                    break;
                }
                this.canFindHandlers = true;
                this.releaseGesture();
                this.clearStart();
                this.clearTouch();
                this.maxPointerMoveDistance = 0;
                event.stopPropagation();
                break;

            case 'key':
                this.currentTouch.key = event.which || event.keyCode;
                this.currentHandlers.focus?.markLayoutDirty('key-event');
     
                break;
                
            case 'keydown':
                this.currentTouch.key = event.which || event.keyCode;
                this.currentHandlers.focus?.markLayoutDirty('keydown-event');
                
                break;                  

            case 'resize':
                this.windowEpoch++;
                this.resizeRoot();
                getManager().getAvailableDoms().forEach(t => {
                    if (t.targets['onResize']) {
                        t.markLayoutDirty('resize-event');
                    }
                });
                break;

            case 'scroll':
                if (isWindowEvent) {
                    this.windowEpoch++;
                    this.windowScrollX = window.scrollX | 0;
                    this.windowScrollY = window.scrollY | 0;
                    getLocationManager().domIslandSet.forEach(t => {
                        t.markLayoutDirty('window-scroll-event');
                    });

                } else if (tmodel?.hasDom()) {
                    const scrollTop = tmodel.$dom.getScrollTop();
                    const scrollLeft = tmodel.$dom.getScrollLeft();

                    const movedX = tmodel.getScrollLeft() !== scrollLeft;
                    const movedY = tmodel.getScrollTop() !== scrollTop;
                    if (movedX) {
                        tmodel.val('scrollLeft', scrollLeft);
                    }
                    if (movedY) {
                        tmodel.val('scrollTop', scrollTop);
                    }
                    if (movedX || movedY) {
                        this.scheduleContainerScrollEnd(tmodel, movedX, movedY);
                    }

                    tmodel.visibilityDirty = true;
                    tmodel.markLayoutDirty('container-scroll-event');
                }

                break;
        }
                
        getRunScheduler().schedule(0, `${tmodel?.oid}-${originalName}-${eventName}-${(event.target.tagName || '').toUpperCase()}`);        
    }
    
    queueScrollEndEvent(axis, handler) {
        if (!handler) {
            return;
        }

        const eventType = axis === 'x' ? 'scrollleftend' : 'scrolltopend';

        this.removeScrollEndEvents(axis);

        this.eventQueue.push({
            eventName: eventType,
            eventType,
            originalName: eventType,
            tmodel: handler,
            originalEvent: undefined,
            timeStamp: TUtil.now(),
            synthetic: true
        });


        this.eventEpoch++;

        handler.markEventDirty();
        handler.markLayoutDirty(eventType);
        
        getRunScheduler().schedule(0, eventType);
    }

    scheduleContainerScrollEnd(tmodel, movedX, movedY) {
        // Independent panes can scroll in the same frame. Remember which
        // axes changed during each pane's burst until its own quiet period.
        const pending = this.containerScrollEnds.get(tmodel) ?? {};
        clearTimeout(pending.timer);
        pending.x ||= movedX;
        pending.y ||= movedY;
        pending.timer = setTimeout(() => {
            this.containerScrollEnds.delete(tmodel);
            if (!tmodel.hasDom() || !tmodel.$dom.element.isConnected) {
                return;
            }
            if (pending.x) {
                this.queueContainerScrollEndEvent('x', tmodel);
            }
            if (pending.y) {
                this.queueContainerScrollEndEvent('y', tmodel);
            }
        }, 450);
        this.containerScrollEnds.set(tmodel, pending);
    }

    queueContainerScrollEndEvent(axis, tmodel) {
        const eventType = axis === 'x' ? 'containerscrollleftend' : 'containerscrolltopend';

        this.eventQueue = this.eventQueue.filter(e => e.eventType !== eventType || e.tmodel !== tmodel);

        this.eventQueue.push({
            eventName: eventType,
            eventType,
            originalName: eventType,
            tmodel,
            originalEvent: undefined,
            timeStamp: TUtil.now(),
            synthetic: true
        });

        this.eventEpoch++;

        tmodel.markEventDirty();
        tmodel.markLayoutDirty(eventType);

        getRunScheduler().schedule(0, eventType);
    } 
    
    removeScrollEndEvents(axis) {
        const type = axis === 'x' ? 'scrollleftend' : 'scrolltopend';
        this.eventQueue = this.eventQueue.filter(event => event.eventType !== type);
    }

    resizeRoot() {
        const root = tRoot();
        const width = root.val('screenWidth');
        const height = root.val('screenHeight');
        TargetExecutor.executeDeclarativeTarget(root, 'screenWidth');
        TargetExecutor.executeDeclarativeTarget(root, 'screenHeight');

        // Fixed-size branches also depend on the screen clip, even when
        // no model in the branch declares an onResize handler.
        if (width !== root.val('screenWidth') || height !== root.val('screenHeight')) {
            root.visibilityDirty = true;
        }
    }

    preventDefault(tmodel, eventName) {
        if (tmodel && (tmodel.preventDefault() === true || (Array.isArray(tmodel.preventDefault()) && tmodel.preventDefault().includes(eventName)))) {
            return true;
        }
        return false;
    }

    getTModelFromEvent(event) {
        const el = event.currentTarget || event.target;

        let oid;
        if (el && el.nodeType === 1) {
            oid = el.getAttribute('tgjs-oid') || el.id;
        }
        
        if (!oid || !getManager().visibleOidMap[oid]) {
            oid = el?.id;
            if (!oid || !getManager().visibleOidMap[oid]) {
                oid = $Dom.findNearestParentWithId(event.target);
            }        
        }
        
        return getManager().visibleOidMap[oid];
    }

    clearStart() {
        this.start0 = undefined;
        this.start1 = undefined;
    }
    
    clearEnd() {
        this.end0 = undefined;
        this.end1 = undefined;        
    }

    clearTouch() {
        this.currentTouch = {
            deltaY: 0,
            deltaX: 0,
            prevDeltaX: 0,
            prevDeltaY: 0,
            pinchDelta: 0,
            key: '',
            manualMomentumFlag: false,
            orientation: 'none',
            dir: '',
            source: ''
        };
    }

    clearAll() {
        this.releaseGesture();
        this.clearStart();
        this.clearTouch();
        this.eventQueue.length = 0;
        this.priorityEventTModels.clear();
        this.canFindHandlers = true;
        this.lastEvent = undefined;
        this.attachedEventMap = {};
        this.eventTargetMap = {};
        this.swipeStartX = 0;
        this.swipeStartY = 0;
        this.hovered.clear(); 
        for (const pending of this.containerScrollEnds.values()) {
            clearTimeout(pending.timer);
        }
        this.containerScrollEnds.clear();
        this.scrollEndTimeStamp.x = 0;
        this.scrollEndTimeStamp.y = 0;
        this.maxPointerMoveDistance = 0;
        
        this.currentHandlers = {
            touch: null,
            click: null,
            scrollLeft: null,
            scrollTop: null,
            swipe: null,
            pinch: null,
            focus: null,
            justFocused: null,
            blur: null,
            leave: null,
            enter: null,
            start: null,
            end: null,
            hover: null
        };        
    }

    deltaX() {
        return this.currentTouch.deltaX;
    }

    deltaY() {
        return this.currentTouch.deltaY;
    }
    
    cursorX() {
        return this.cursor.x;
    }
    
    cursorY() {
        return this.cursor.y;
    }
    
    swipeX() {
        return this.cursor.x - this.swipeStartX;
    }

    swipeY() {
        return this.cursor.y - this.swipeStartY;
    }
    
    pinchDelta() {
        return this.currentTouch.pinchDelta;
    }

    dir() {
        return this.currentTouch.dir;
    }

    getScrollLeftHandler() {
        return this.currentHandlers.scrollLeft;
    }

    getScrollTopHandler() {
        return this.currentHandlers.scrollTop;
    }
    
    getWindowScrollX() { return this.windowScrollX; }
    getWindowScrollY() { return this.windowScrollY; }
    getWindowEpoch() { return this.windowEpoch; }

    getPinchHandler() {
        return this.currentHandlers.pinch;
    }

    getClickHandler() {
        return this.currentHandlers.click;
    }
    
    getTouchCount() {
        return this.touchCount;
    }

    isClickEvent() {
        return this.getEventType() === 'click';
    }
    
    isMoveEvent() {
        return this.getEventType() === 'move';
    }
    
    isResizeEvent() {
        return this.getEventType() === 'resize';
    }
    
    isSwipeEvent() {
        return this.isMoveEvent() && this.hasDelta() && this.touchCount === 1;
    }
    
    isScrollEvent() {
        return this.hasDelta() && this.isCurrentSource('wheel');        
    }
    
    hasDelta() {
        return this.deltaX() !== 0 || this.deltaY() !== 0;
    }
    
    isEndEvent() {
        return this.getEventType() === 'end' || this.getEventType() === 'click';
    }
    
    isStartEvent() {
        return this.getEventType() === 'start';        
    }

    getEventName() {
        return this.currentEventName;
    }
    
    getCurrentOriginalEvent() {
        return this.currentOriginalEvent;
    }
    
    getEventType() {
        return this.currentEventType;
    }  
    
    getEventTModel() {
        return this.currentEventTModel;
    }
    
    isClickHandler(handler) {
        return this.getClickHandler() === handler && this.isClickEvent();
    }

    isEnterHandler(handler) {
        if (handler && handler === this.currentHandlers.enter && this.getEventName() === 'mouseenter') {

            if (this.hovered.has(handler.oid)) {
                return false;
            }
            
            this.hovered.add(handler.oid);
            return true;
        }
            return false;
        }

    isLeaveHandler(handler) {

        if (handler && handler === this.currentHandlers.leave && this.getEventName() === 'mouseleave') {

            if (!this.hovered.has(handler.oid)) {
                return false;
            }

            this.hovered.delete(handler.oid);
            return true;
        }
        return false;
    }

    isHoverHandler(handler) {
        return handler === this.currentHandlers.hover;
    }    
        
    isSwipeHandler(handler) {
        return handler === this.currentHandlers.swipe;
    }
    
    isStartHandler(handler) {
        return handler === this.currentHandlers.start;
    }
    
    isEndHandler(handler) {
        return handler === this.currentHandlers.end;
    } 
    
    onFocus(handler) {
        return this.currentHandlers.justFocused === handler;        
    }
    
    onBlur(handler) {
        return this.currentHandlers.blur === handler;        
    } 
    
    hasFocus(handler) {
        return this.currentHandlers.focus === handler;
    }

    isScrollLeftHandler(handler) {
        return this.currentHandlers.scrollLeft === handler;
    }

    isScrollTopHandler(handler) {
        return this.currentHandlers.scrollTop === handler;
    }
    
    isScrollLeftEndHandler(handler) {
        return this.currentHandlers.scrollLeft === handler && this.currentEventType === 'scrollleftend';
    }

    isScrollTopEndHandler(handler) {
        return this.currentHandlers.scrollTop === handler && this.currentEventType === 'scrolltopend';
    } 
    
    isScrolling() {
        return this.scrollEndTimeStamp.x > 0 || this.scrollEndTimeStamp.y > 0;
    }

    isContainerScrolling() {
        return this.windowScrollEndTimer > 0;
    }

    isPinchHandler(handler) {
        return this.currentHandlers.pinch === handler;
    }

    isCurrentSource(source) {
        return this.currentTouch.source === source;
    }
    
    isFormHandler(tmodel) {
        const ev = this.currentOriginalEvent;
        const el = tmodel.$dom?.element;
        const tgt = ev?.target;
        return !!(el && tgt && (tgt === el || el.contains?.(tgt)));
    }
    
    getOrientation() {
        return this.currentTouch.orientation;
    }

    countTouches(event) {
        return event.touches?.length ?? event.originalEvent?.touches?.length;
    }

    getTouch(event, index = 0) {
        const e = event.touches?.[index] ||
            event.originalEvent?.touches?.[index] ||
            event;

        const x = TUtil.isDefined(e.clientX) ? e.clientX : e.pageX || 0;
        const y = TUtil.isDefined(e.clientY) ? e.clientY : e.pageY || 0;
        return {
            x,
            y,
            originalX: x,
            originalY: y,
            target: e.target,
            timeStamp: TUtil.now()
        };
    }

    move(event) {
        if (this.touchCount === 1) {
            this.start0.y = this.end0 ? this.end0.y : this.start0.y;
            this.start0.x = this.end0 ? this.end0.x : this.start0.x;
            
            this.end0 = this.getTouch(event);

            if (TUtil.isDefined(this.end0)) {
                const distance = TUtil.distance(
                    this.start0.originalX,
                    this.start0.originalY,
                    this.end0.x,
                    this.end0.y
                );

                this.maxPointerMoveDistance = Math.max(
                    this.maxPointerMoveDistance,
                    distance
                );
                
                const deltaX = this.start0.x - this.end0.x;
                const deltaY = this.start0.y - this.end0.y;
                this.setDeltaXDeltaY(deltaX, deltaY, 'touch');
            }
        } else if (this.touchCount >= 2) {
            this.end0 = this.getTouch(event);
            this.end1 = this.getTouch(event, 1);

            const length1 = TUtil.distance(this.start0.x, this.start0.y, this.start1.x, this.start1.y);
            const length2 = TUtil.distance(this.end0.x, this.end0.y, this.end1.x, this.end1.y);

            this.currentTouch.pinchDelta = length1 > 0 ? length2 / length1 - 1 : 0;

            this.start0 = this.end0;
            this.start1 = this.end1;
        }
    }

    end() {
        if (this.touchCount <= 1 && this.start0) {
                        
            let deltaX = 0, deltaY = 0, period = 0, startPeriod = 0;
            
            if (TUtil.isDefined(this.end0)) {
                deltaX = this.start0.originalX - this.end0.x;
                deltaY = this.start0.originalY - this.end0.y;
                startPeriod = TUtil.now() - this.start0.timeStamp;
                period = startPeriod < 250 ? TUtil.now() - this.start0.timeStamp : 0;
            }
            let momentum;
                        
            if (this.currentTouch.orientation === 'horizontal' && Math.abs(deltaX) > 0 && period > 0) {
                momentum = TUtil.momentum(0, deltaX, period);
                this.scrollEndTimeStamp.x = this.end0.timeStamp + momentum.duration;
                if ((this.scrollEndTimeStamp.x - TUtil.now()) > 0) {                
                    this.currentTouch.deltaX = momentum.distance;
                    this.currentTouch.manualMomentumFlag = true;
                }
            } else if (this.currentTouch.orientation === 'vertical' && Math.abs(deltaY) > 0 && period > 0) {
                momentum = TUtil.momentum(0, deltaY, period);
                this.scrollEndTimeStamp.y = this.end0.timeStamp + momentum.duration;
                if ((this.scrollEndTimeStamp.y - TUtil.now()) > 0) {                    
                    this.currentTouch.deltaY = momentum.distance;
                    this.currentTouch.manualMomentumFlag = true;
                }
            } 
        }
    }

    setDeltaXDeltaY(deltaX, deltaY, source) {
        const diff = Math.abs(deltaX) - Math.abs(deltaY);

        if (diff >= 1) {
            if (this.currentTouch.orientation === 'none' ||
                (this.currentTouch.orientation === 'vertical' && diff >= 2) ||
                this.currentTouch.orientation === 'horizontal') {
                this.currentTouch.orientation = 'horizontal';
            }
        } else if (this.currentTouch.orientation === 'none' ||
            (this.currentTouch.orientation === 'horizontal' && diff <= -2) ||
            this.currentTouch.orientation === 'vertical') {
            this.currentTouch.orientation = 'vertical';
        }

        const now = TUtil.now();
        const endDelay = source === 'touch' ? 0 : 500;

        if (this.currentTouch.orientation === 'horizontal') {
            this.currentTouch.dir = deltaX < 0 ? 'left' : deltaX > 0 ? 'right' : this.currentTouch.dir;
            this.scrollEndTimeStamp.x = now + endDelay;
            this.removeScrollEndEvents('x');
        } else {
            this.currentTouch.dir = deltaY < 0 ? 'up' : deltaY > 0 ? 'down' : this.currentTouch.dir;
            this.scrollEndTimeStamp.y = now + endDelay;
            this.removeScrollEndEvents('y');
        }

        this.currentTouch.source = source;

        // Accumulate movement deltas before they get reset in `captureEvents` to sync with the task cycle when movement is too fast
        this.currentTouch.prevDeltaX += deltaX;
        this.currentTouch.prevDeltaY += deltaY;

        this.currentTouch.deltaX = this.currentTouch.prevDeltaX;
        this.currentTouch.deltaY = this.currentTouch.prevDeltaY;

        if (endDelay && (this.scrollEndTimeStamp.x > 0 || this.scrollEndTimeStamp.y > 0)) {
            getRunScheduler().schedule(endDelay, 'scroll-end-check');
        }
    }
    
    wheel(event) {
        let deltaX = 0;
        let deltaY = 0;

        this.currentTouch.pinchDelta = 0;

        this.start0 = this.getTouch(event);

        if (event.ctrlKey && 'deltaY' in event) {
            this.currentTouch.pinchDelta = Math.exp(-event.deltaY * 0.002) - 1;
        } else if ('deltaX' in event) {
            deltaX = event.deltaX;
            deltaY = event.deltaY;
        } else if ('wheelDeltaX' in event) {
            deltaX = -event.wheelDeltaX / 120;
            deltaY = -event.wheelDeltaY / 120;
        } else if ('wheelDelta' in event) {
            deltaX = -event.wheelDelta / 120;
        } else if ('detail' in event) {
            deltaX = event.detail / 3;
        }

        this.setDeltaXDeltaY(deltaX, deltaY, 'wheel');
    }
}

export { EventListener };