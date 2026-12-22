// TModelUtil.js
import { TUtil } from "./TUtil.js";
import { TargetUtil } from "./TargetUtil.js";
import { TargetData } from "./TargetData.js";
import { getRunScheduler, getManager, getLoader, getAnimationManager } from "./App.js";
import { $Dom } from "./$Dom.js";
import { ColorUtil } from "./ColorUtil.js";
import { Easing } from "./Easing.js";

/**
 * It provides helper functions for TModel.
 */
class TModelUtil {
    // A virtualized list only mounts visible rows. Let the existing content
    // slot preserve the layout extent even when the last row has no DOM.
    static syncScrollExtent(tmodel) {
        const dom = tmodel.$dom;
        const { overflow, overflowX: x = overflow, overflowY: y = overflow } = tmodel.actualValues;
        const scrollX = x === 'auto' || x === 'scroll';
        const scrollY = y === 'auto' || y === 'scroll';
        if ((!scrollX && !scrollY && !dom.hasScrollExtent) || dom.isNoSlotHost()) {
            return;
        }
        const width = scrollX && tmodel.getContentWidth() > tmodel.getWidth() ? tmodel.getContentWidth() : 0;
        const height = scrollY && tmodel.getContentHeight() > tmodel.getHeight() ? tmodel.getContentHeight() : 0;
        if (!width && !height && !dom.hasScrollExtent) {
            return;
        }
        dom.ensureSlotMode();
        const slot = dom.findContentSlot();
        if (!slot) {
            return;
        }
        const minWidth = width ? width + 'px' : '';
        const minHeight = height ? height + 'px' : '';
        if (slot.style.minWidth !== minWidth) {
            slot.style.minWidth = minWidth;
        }
        if (slot.style.minHeight !== minHeight) {
            slot.style.minHeight = minHeight;
        }
        dom.hasScrollExtent = !!(width || height);
    }

    static async restoreScroll(page) {
        const left = page.scrollLeft || 0;
        const top = page.scrollTop || 0;

        window.scrollTo(left, top);

        if (left === 0 && top === 0) {
            return;
        }

        await new Promise(requestAnimationFrame);
        window.scrollTo(left, top);

        await new Promise(requestAnimationFrame);
        window.scrollTo(left, top);
    }
    
    static getRootDom() {
        return $Dom.query("#tgjs-root") ? new $Dom("#tgjs-root") : new $Dom("body");
    }
    
    static getPageDom() {
        return new $Dom("body");
    } 

    static captureDomState($root) {
        const root = $root?.getElement();

        if (!root) {
            return undefined;
        }

        const controls = [];
        const scrollPositions = [];
        const doc = root.ownerDocument;
        const focusedElement = doc.activeElement;
        const activeElement = focusedElement === doc.body || focusedElement === doc.documentElement ? null : focusedElement;
        const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);

        let element = root;
        let index = 0;
        let controlIndex = 0;
        let activeIndex = -1;

        while (element) {
            const kind = element.localName;

            if (element === activeElement) {
                activeIndex = index;
            }

            switch (kind) {
                case "input": {
                    const currentControlIndex = controlIndex++;

                    if (element.type !== "file") {
                        controls.push({
                            index,
                            controlIndex: currentControlIndex,
                            kind,
                            value: element.value,
                            checked: element.checked,
                            indeterminate: element.indeterminate
                        });
                    }
                    break;
                }
                case "textarea":
                    controls.push({ index, controlIndex: controlIndex++, kind, value: element.value });
                    break;
                case "select": {
                    const options = element.options;
                    const selected = new Array(options.length);

                    for (let i = 0; i < options.length; i++) {
                        selected[i] = options[i].selected;
                    }

                    controls.push({ index, controlIndex: controlIndex++, kind, selected });
                    break;
                }
                case "details":
                    controls.push({ index, controlIndex: controlIndex++, kind, open: element.open });
                    break;
            }

            const scrollLeft = element.scrollLeft;
            const scrollTop = element.scrollTop;

            if (scrollLeft || scrollTop) {
                scrollPositions.push({ index, scrollLeft, scrollTop });
            }

            element = walker.nextNode();
            index++;
        }

        let selection;

        if (activeIndex >= 0 && typeof activeElement.selectionStart === "number") {
            selection = {
                start: activeElement.selectionStart,
                end: activeElement.selectionEnd,
                direction: activeElement.selectionDirection
            };
        }

        return { controls, scrollPositions, activeIndex, selection };
    }

    static restoreMountedDom($root, domState) {
        const root = $root?.getElement();
        const states = domState?.controls;

        if (!root || !states?.length) {
            return;
        }

        const selector = "input,textarea,select,details";
        const offset = root.matches(selector) ? 1 : 0;
        const elements = root.querySelectorAll(selector);

        for (const state of states) {
            const element = offset && state.controlIndex === 0
                ? root
                : elements[state.controlIndex - offset];

            if (!element || element.localName !== state.kind) {
                continue;
            }

            switch (state.kind) {
                case "input":
                    if (element.value !== state.value) {
                        element.value = state.value;
                    }
                    if (element.checked !== state.checked) {
                        element.checked = state.checked;
                    }
                    if (element.indeterminate !== state.indeterminate) {
                        element.indeterminate = state.indeterminate;
                    }
                    break;
                case "textarea":
                    if (element.value !== state.value) {
                        element.value = state.value;
                    }
                    break;
                case "select": {
                    const options = element.options;
                    const selected = state.selected || [];

                    for (let i = 0; i < options.length; i++) {
                        const value = selected[i] === true;

                        if (options[i].selected !== value) {
                            options[i].selected = value;
                        }
                    }
                    break;
                }
                case "details":
                    if (element.open !== state.open) {
                        element.open = state.open;
                    }
                    break;
            }
        }
    }

    static async restoreDomInteractionState($root, domState, { focus = "editable" } = {}) {
        
        const root = $root?.getElement();

        if (!root || !domState) {
            return;
        }

        const scrollPositions = domState.scrollPositions || [];
        let activeIndex = domState.activeIndex ?? -1;

        if (root === root.ownerDocument.body && activeIndex === 0) {
            activeIndex = -1;
        }

        if (!scrollPositions.length && activeIndex < 0) {
            return;
        }

        // Wait only when restoring nonzero scroll positions.
        //if (scrollPositions.length) {
        //    await new Promise(requestAnimationFrame);
        //}

        const lastScrollIndex = scrollPositions.length ? scrollPositions[scrollPositions.length - 1].index : -1;
        const lastIndex = Math.max(activeIndex, lastScrollIndex);
        const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);

        let element = root;
        let activeElement;
        let scrollIndex = 0;

        for (let index = 0; element && index <= lastIndex; index++, element = walker.nextNode()) {
            if (index === activeIndex) {
                activeElement = element;
            }

            if (scrollIndex < scrollPositions.length && scrollPositions[scrollIndex].index === index) {
                const state = scrollPositions[scrollIndex++];

                const left = element.scrollLeft;
                const top = element.scrollTop;

                if (left !== state.scrollLeft) {
                    element.scrollLeft = state.scrollLeft;
                }

                if (top !== state.scrollTop) {
                    element.scrollTop = state.scrollTop;
                }
            }
        }
        
        if (!activeElement || focus === "none") {
            return;
        }

        if (focus === "editable") {
            const tag = activeElement.localName;

            const editable = tag === "textarea" || tag === "select" || (tag === "input" && activeElement.type !== "hidden") 
                    || activeElement.isContentEditable;

            if (!editable) {
                return;
            }
        }

        try {
            activeElement.focus({ preventScroll: true });
        } catch {
            activeElement.focus?.();
        }

        if (domState.selection && typeof activeElement.setSelectionRange === "function") {
            try {
                activeElement.setSelectionRange(domState.selection.start, domState.selection.end, domState.selection.direction);
            } 
            catch {}
        }

    }

    static getMarginValue(tmodel, side) {
        const margin = tmodel.val("margin");

        if (typeof margin === "number") {
            return margin;
        }

        if (Array.isArray(margin)) {
            if (margin.length === 2) {
                const [vertical, horizontal] = margin;
                return side === "top" || side === "bottom" ? vertical : horizontal;
            }

            if (margin.length === 4) {
                const [top, right, bottom, left] = margin;

                if (side === "top") { return top; }
                if (side === "right") { return right; }
                if (side === "bottom") { return bottom; }
                if (side === "left") { return left; }
            }
        }

        return 0;
    }

    static getPaddingValue(tmodel, side) {
        const padding = tmodel.val("padding");

        if (typeof padding === "number") {
            return padding;
        }

        if (Array.isArray(padding)) {
            if (padding.length === 2) {
                const [vertical, horizontal] = padding;
                return side === "top" || side === "bottom" ? vertical : horizontal;
            }

            if (padding.length === 4) {
                const [top, right, bottom, left] = padding;

                if (side === "top") { return top; }
                if (side === "right") { return right; }
                if (side === "bottom") { return bottom; }
                if (side === "left") { return left; }
            }
        }

        return 0;
    }

    static shouldMeasureHeightFromDom(tmodel) {
        if (tmodel.val('heightFromDom') === false) {
            return false;
        }

        return (!tmodel.excludeDefaultStyling()
                && !TUtil.isDefined(tmodel.targetValues.height)
                && !tmodel.val('heightFromDom')
                && !TModelUtil.isHeightDefined(tmodel)
                && !tmodel.hasChildren())
                || tmodel.val('heightFromDom');
    }

    static shouldMeasureWidthFromDom(tmodel) {
        if (tmodel.val('widthFromDom') === false) {
            return false;
        }

        return (!tmodel.excludeDefaultStyling()
                && !tmodel.reuseDomDefinition()
                && !tmodel.val('widthFromDom')
                && !TUtil.isDefined(tmodel.targetValues.width)
                && !TModelUtil.isWidthDefined(tmodel)
                && !tmodel.hasChildren())
                || tmodel.val('widthFromDom');
    }

    static isHeightDefined(tmodel) {
        return tmodel.isTargetImperative('height')
                || !!tmodel.allTargetMap['height']
                || !!tmodel.allTargetMap['dim']
                || TUtil.isDefined(tmodel.targets.style?.height);
    }

    static isWidthDefined(tmodel) {
        return tmodel.isTargetImperative('width')
                || !!tmodel.allTargetMap['width']
                || !!tmodel.allTargetMap['dim']
                || TUtil.isDefined(tmodel.targets.style?.width);
    }

    static isXDefined(tmodel) {
        return !!tmodel.allTargetMap['x'] || !!tmodel.targetValues['x'];
    }

    static isYDefined(tmodel) {
        return !!tmodel.allTargetMap['y'] || !!tmodel.targetValues['y'];
    }

    static useContentWidth(tmodel) {
        return !TModelUtil.isWidthDefined(tmodel) && !tmodel.val('widthFromDom') && tmodel.getContentWidth() > 0;
    }

    static useContentHeight(tmodel) {
        return !TModelUtil.isHeightDefined(tmodel) && !tmodel.val('heightFromDom') && tmodel.getContentHeight() > 0;
    }

    static createDom(tmodel) {
        tmodel.$dom = new $Dom();
        tmodel.$dom.create(tmodel.getBaseElement());
            
        getLoader().observeDomImage(tmodel, tmodel.$dom.element);
    }

    static patchDom(tmodel) {
        tmodel.$dom.ensureId(tmodel.oid);
        tmodel.$dom.attr('tgjs', 'true');
        if (tmodel.getHtml()) {
            tmodel.isTextOnly() ? tmodel.$dom.text(tmodel.getHtml()) : tmodel.$dom.html(tmodel.getHtml());
        }
        tmodel.setLastUpdate('html');
        // Native CSS 3D: perspective is a style on the containing element.
        if (Object.hasOwn(tmodel.targets ?? {}, 'perspective')) {
            TModelUtil.applyDomPerspective(tmodel, tmodel.val('perspective') ?? tmodel.targets.perspective);
        }
    }   
    
    static initStyleMaps(tmodel) {
        tmodel.domHeightTimestamp = 0;
        tmodel.domWidthTimestamp = 0;
        tmodel.tfMap = {};
        tmodel.styleMap = {};

        for (const [key] of tmodel.allStyleTargetMap ?? []) {
            if (TUtil.isDefined(tmodel.val(key))) {
                tmodel.addToStyleTargetList(key);
            }
        }
    }
        
    static getTransformValue(tmodel, key) {
        let value;
        if (key === 'x') {
            value = Math.floor(tmodel.getX());
        } else if (key === 'y') {
            value = Math.floor(tmodel.getY());
        } else if (TargetData.transformMap[key]) {
            value = TargetData.rotate3D[key]
                    ? tmodel.val(key)
                    : TargetData.scaleMap[key]
                    ? TUtil.formatNum(tmodel.val(key), 2)
                    : tmodel.floorVal(key);
        }
        return value;
    }

    static fixStyle(tmodel, { keys, frame } = {}) {
        const commit = keys !== undefined || frame !== undefined;
        
        if (!tmodel.$dom?.element) {
            return;
        }
                
        let styleValues;

        if (frame) {
            styleValues = new Map([ ...Object.entries(frame.styleMap ?? {}), ...Object.entries(frame.tfMap ?? {}) ]);
        } else {
            const styleKeys = keys ? [...keys].map(key => TargetUtil.getTargetName(key)) : [...(tmodel.styleTargetMap?.keys() ?? [])];
            styleValues = new Map(styleKeys.map(key => [key, tmodel.val(key)]));
        }

        if (!styleValues.size) {
            return;
        }

        let transformUpdate = false;

        for (const [key, value] of styleValues) {

            if (!commit && tmodel.isKeyAnimating(key)) {
                continue;
            }

            if (!TUtil.isDefined(value)) {
                continue;
            }
            
            if (key === 'perspective' && TModelUtil.usesDomPerspective(tmodel)) {
                TModelUtil.applyDomPerspective(tmodel, value);
                continue;
            }

            if (TargetData.transformMap[key]) {
                const transformValue = frame ? value : TModelUtil.getTransformValue(tmodel, key);

                if (TUtil.isDefined(transformValue) && (commit || tmodel.tfMap[key] !== transformValue)) {
                    tmodel.tfMap[key] = transformValue;
                    transformUpdate = true;
                }
            } else if (key === 'dim') {
                TModelUtil.applyDimensionStyle(tmodel, 'width', value);
                TModelUtil.applyDimensionStyle(tmodel, 'height', value);
            } else if (key === 'width' || key === 'height') {
                TModelUtil.applyDimensionStyle(tmodel, key, value);
            } else if (commit || tmodel.styleMap[key] !== value) {
                const cssValue = typeof value === 'number' && TargetData.styleWithUnitMap[key] ? `${value}px` : `${value}`;

                tmodel.$dom.style(key, cssValue);
                tmodel.styleMap[key] = value;               
            }
        }

        if (transformUpdate) {
            tmodel.$dom.transform(TModelUtil.getTransformString(tmodel, tmodel.tfMap));
            if (!commit && tmodel.lastBatch?.transformAnimation) {
                getAnimationManager().syncTransform(tmodel, styleValues.keys());
            }
        }
        
        if (!commit) {
            tmodel.styleTargetMap.clear();
        }
    }

    static applyDimensionStyle(tmodel, key, value) {
        if (!TUtil.isDefined(value)) {
            return;
        }

        const cssValue = typeof value === 'number' ? `${Math.floor(value)}px` : value;

        if (tmodel.styleMap[key] !== value || tmodel.$dom.style(key) !== cssValue) {
            tmodel.styleMap[key] = value;
            tmodel.$dom.style(key, cssValue);
            
            if (tmodel.isDomIsland()) {
                tmodel.originWindowEpoch = -1;
                getRunScheduler().schedule(1, 'domIslandDimensionStyle');
            }            
        }
    }
    
    static resolveDimension(value, parentSize) {
        if (typeof value !== 'string') {
            return value;
        }

        const str = value.trim();
        const dimension = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:px|%)$/i;

        const convert = (term) => {
            const number = parseFloat(term);

            if (term.endsWith('%')) {
                if (!Number.isFinite(parentSize)) {
                    throw new Error(`Percentage dimension requires a definite parent size: ${value}`);
                }
                return number * parentSize / 100;
            }

            return number;
        };

        if (dimension.test(str)) {
            return convert(str);
        }

        const calc = /^calc\((.*)\)$/i.exec(str);

        if (!calc) {
            throw new Error(`Unsupported dimension: ${value}`);
        }

        const expression = calc[1].replace(/\s+/g, '');
        // Keep each sign with its term. Validate the whole term once.
        const terms = expression.split(/(?=[+-])/);

        if (!terms.every(term => dimension.test(term))) {
            throw new Error(`Unsupported calc expression: ${value}`);
        }

        return terms.reduce((total, term) => total + convert(term), 0);
    }
    
    static commitAnimatedStyles(tmodel, originalKeys) {
        if (!originalKeys?.size) {
            return;
        }

        TModelUtil.fixStyle(tmodel, { keys: originalKeys });
    }

    static setWidthFromDom(child) {
        const timestamp = child.domWidthTimestamp;
        const parent = child.getParent();
        const domParent = child.getDomParent();

        let rerender = false;
        if (getManager().needsRerender(child)) {
            child.isTextOnly() ? child.$dom.text(child.getHtml()) : child.$dom.html(child.getHtml());
            rerender = true;
        }

        if (rerender || (parent && timestamp <= parent.getDimLastUpdate()) || (domParent && timestamp <= domParent.getDimLastUpdate())) {
            child.$dom.width('auto');
            let width = child.$dom.width();
            width = width > 0 && child.getHtml() ? width + 1 : width;
            child.domWidthTimestamp = TUtil.now();

            child.val('width', width);

            if (width > 0 || (width === 0 && child.lastVal('width') > 0)) {
                child.addToStyleTargetList('width');
            }
            
            child.markLayoutDirty('width');
            
            getRunScheduler().schedule(15, 'resize');
        }
    }

    static setHeightFromDom(child) {
        const timestamp = child.domHeightTimestamp;
        const parent = child.getParent();
        const domParent = child.getDomParent();

        let rerender = false;
        if (getManager().needsRerender(child)) {
            child.isTextOnly() ? child.$dom.text(child.getHtml()) : child.$dom.html(child.getHtml());
            rerender = true;
        }

        if (rerender || (parent && timestamp <= parent.getDimLastUpdate()) || (domParent && timestamp <= domParent.getDimLastUpdate())) {
            child.$dom.height('auto');
            const height = child.$dom.height();
            child.domHeightTimestamp = TUtil.now();

            child.val('height', height);

            if (height > 0 || (height === 0 && child.lastVal('height') > 0)) {
                child.addToStyleTargetList('height');
            }
            
            child.markLayoutDirty('height'); 

            getRunScheduler().schedule(15, 'resize');
        }
    }

    static easingMorph(tmodel, key, from, to, step, steps) {
        const easingName = tmodel.getTargetEasing(key);
        const easing = easingName ? Easing.easingFunction(easingName) : undefined;

        const easingStep = easing ? easing(tmodel.getTargetStepPercent(key, step, steps)) : tmodel.getTargetStepPercent(key, step, steps);

        return TModelUtil.morph(key, from, to, easingStep);
    }
      
    static morph(key, from, to, easingStep) {

        if (TargetData.colorMap[TargetUtil.getTargetName(key)]) {
            const targetColors = ColorUtil.color2Integers(to);
            const lastColors = from ? ColorUtil.color2Integers(from) : ColorUtil.color2Integers('#fff');

            if (targetColors && lastColors) {
                const red = Math.floor(targetColors[0] * easingStep + lastColors[0] * (1 - easingStep));
                const green = Math.floor(targetColors[1] * easingStep + lastColors[1] * (1 - easingStep));
                const blue = Math.floor(targetColors[2] * easingStep + lastColors[2] * (1 - easingStep));

                return `rgb(${red},${green},${blue})`;
            } else {
                return to;
            }
        } else {
            return typeof to === 'number' ? from + (to - from) * easingStep : to;
        }
    }

    static fixAsyncStyle(tmodel) {
        if (!tmodel.asyncStyleTargetMap) {
            return;
        }
        
        for (const [key] of tmodel.asyncStyleTargetMap) {

            if (key === 'style') {
                const style = tmodel.getStyle();
                if (TUtil.isDefined(style) && tmodel.styleMap.style !== style) {
                    tmodel.$dom.setStyleByMap(style);
                    if (style.height) {
                        tmodel.val('height', style.height);
                    }
                    if (style.width) {
                        tmodel.val('width', style.width);
                    }
                    tmodel.styleMap.style = style;
                }
            } else if (key === 'attributes') {
                const attributes = tmodel.getAttributes();
                if (TUtil.isDefined(attributes) && tmodel.styleMap.attributes !== attributes) {
                    Object.keys(attributes).forEach(k => {
                        tmodel.$dom.attr(k, attributes[k]);
                    });
                    tmodel.styleMap.attributes = attributes;
                }
            } else if (key === 'css') {
                const css = tmodel.getCss();
                if (tmodel.$dom.css() !== css) {
                    tmodel.$dom.css(css);
                }
            } else if (key === 'perspective' && TModelUtil.usesDomPerspective(tmodel)) {
                TModelUtil.applyDomPerspective(tmodel, tmodel.val(key));
            } else if (TargetData.attributeTargetMap[key]) {
                tmodel.$dom.attr(key, tmodel.val(key));
            } else {
                if (TUtil.isDefined(tmodel.val(key)) && tmodel.styleMap[key] !== tmodel.val(key)) {                   
                    tmodel.$dom.style(key, `${tmodel.val(key)}`);
                    tmodel.styleMap[key] = tmodel.val(key);
                }
            }
        }

        tmodel.asyncStyleTargetMap.clear();
    }

    // The DOM renderer uses native CSS perspective; GPU surfaces keep their
    // existing perspective transform behavior.
    static usesDomPerspective(tmodel) {
        const renderer = tmodel.targets?.renderer;
        if (renderer === 'gpu' && TUtil.webGpuAvailable && !TUtil.webGpuDeviceFailed &&
                Number(tmodel.val?.('perspective') ?? tmodel.targets?.perspective) > 0) {
            return false;
        }
        return renderer === 'dom' || tmodel.dom3DHost === true ||
            (renderer === 'gpu' && (!TUtil.webGpuAvailable || TUtil.webGpuDeviceFailed));
    }

    static applyDomPerspective(tmodel, value) {
        const element = tmodel.$dom?.element;
        if (!element || value === undefined || value === null || !TModelUtil.usesDomPerspective(tmodel)) {
            return;
        }
        const css = typeof value === 'number' ? `${value}px` : String(value);
        if (element.style.perspective !== css) { element.style.perspective = css; }
        tmodel.styleMap.perspective = value;
    }

    static getTransformBaseFromActualValues(tmodel) {

        const base = {};
        const transformMap = TargetData.transformMap;

        for (const key in tmodel.actualValues) {
            if (transformMap[key]) {
                const val = tmodel.actualValues[key];
                if (TUtil.isDefined(val)) {
                    base[key] = val;
                }
            }
        }
        
        return base;
    }  
    
    static num(v, fallback) {
        const n = Number(v);
        return Number.isFinite(n) ? n : fallback;
    }
    
    static shouldUseImplicitTransformOrder(tmodel, names = tmodel.originalTargetNames ?? Object.keys(tmodel.targets ?? {})) {
        if (tmodel.val?.('useTargetTransformOrder')) {
            return true;
        }

        const hasAny = (arr) => arr.some(k => names.indexOf(k) >= 0);

        const hasPerspective = hasAny(["perspective"]);
        const hasTranslate = hasAny(["translateX", "translateY", "translateZ", "x", "y", "z"]);
        const hasRotate = hasAny(["rotateX", "rotateY", "rotateZ"]) ||
            ["rotate3DX", "rotate3DY", "rotate3DZ", "rotate3DAngle"].every(k => hasAny([k]));
        const hasSkew = hasAny(["skewX", "skewY", "skew"]);
        const hasScale = hasAny(["scaleX", "scaleY", "scaleZ"]) ||
                (hasAny(["scale3DX"]) && hasAny(["scale3DY"]) && hasAny(["scale3DZ"]));

        let groups = 0;
        if (hasPerspective) {
           groups++;
        }
        if (hasTranslate) {
           groups++;
        }
        if (hasRotate) {
           groups++;
        }
        if (hasSkew) {
           groups++;
        }
        if (hasScale) {
           groups++;
        }
        
        return groups > 1;
    }
    

    static buildImplicitTransformOrderMap(names) {

        const has = (k) => names.indexOf(k) >= 0;

        const firstIdx = (candidates) => {
            let best = Infinity;
            for (const c of candidates) {
                const i = names.indexOf(c);
                if (i >= 0 && i < best) {
                    best = i;
                }
            }
            return best;
        };

        const hasExplicitTranslate = has("translateX") || has("translateY") || has("translateZ");
        const hasXYZ = has("x") || has("y") || has("z");

        const hasRotate3d = has("rotate3DX") && has("rotate3DY") && has("rotate3DZ") && has("rotate3DAngle");
        const hasScale3d = has("scale3DX") && has("scale3DY") && has("scale3DZ");
        const hasBothSkew = has("skewX") && has("skewY");

        const groups = [];

        if (has("perspective")) {
            groups.push({
                group: "perspective",
                order: firstIdx(["perspective"]),
                outputs: ["perspective"]
            });
        }

        if (hasExplicitTranslate) {
            groups.push({
                group: "translate",
                order: firstIdx(["translateX", "translateY", "translateZ"]),
                outputs: ["translateX", "translateY", "translateZ"].filter(has)
            });
        } else if (hasXYZ) {
            groups.push({
                group: "translate",
                order: firstIdx(["x", "y", "z"]),
                outputs: ["translate3d"]
            });
        }

        if (hasRotate3d) {
            groups.push({
                group: "rotate",
                order: firstIdx(["rotate3DX", "rotate3DY", "rotate3DZ", "rotate3DAngle"]),
                outputs: ["rotate3d"]
            });
        } else {
            const rotKeys = ["rotateX", "rotateY", "rotateZ", "rotate"];
            const rotPresent = rotKeys.filter(has);
            if (rotPresent.length) {
                groups.push({
                    group: "rotate",
                    order: firstIdx(rotKeys),
                    outputs: rotPresent
                });
            }
        }

        if (hasBothSkew) {
            groups.push({
                group: "skew",
                order: firstIdx(["skewX", "skewY"]),
                outputs: ["skew"]
            });
        } else {
            const skewPresent = ["skewX", "skewY"].filter(has);
            if (skewPresent.length) {
                groups.push({
                    group: "skew",
                    order: firstIdx(["skewX", "skewY"]),
                    outputs: skewPresent
                });
            }
        }

        if (hasScale3d) {
            groups.push({
                group: "scale",
                order: firstIdx(["scale3DX", "scale3DY", "scale3DZ"]),
                outputs: ["scale3d"]
            });
        } else {
            const scaleKeys = ["scaleX", "scaleY", "scaleZ", "scale"];
            const scalePresent = scaleKeys.filter(has);
            if (scalePresent.length) {
                groups.push({
                    group: "scale",
                    order: firstIdx(scaleKeys),
                    outputs: scalePresent
                });
            }
        }

        const tieRank = {perspective: 0, translate: 1, rotate: 2, skew: 3, scale: 4};

        groups.sort((a, b) => {
            const oa = Number.isFinite(a.order) ? a.order : Infinity;
            const ob = Number.isFinite(b.order) ? b.order : Infinity;
            if (oa !== ob) {
                return oa - ob;
            }
            return (tieRank[a.group] ?? 999) - (tieRank[b.group] ?? 999);
        });

        const orderList = groups.flatMap(g => g.outputs);
        const map = {};
        orderList.forEach((k, i) => map[k] = i);
        return map;        
    }

    static getTransformOperationMap(values) {
        const operations = {};
        const has = key => TUtil.isDefined(values[key]);
        const explicitTranslate = ['translateX', 'translateY', 'translateZ'].some(has);
        const rotate3d = ['rotate3DX', 'rotate3DY', 'rotate3DZ', 'rotate3DAngle'].every(has);
        const scale3d = ['scale3DX', 'scale3DY', 'scale3DZ'].every(has);
        const skew = has('skewX') && has('skewY');
        const number = (key, fallback = 0) => TModelUtil.num(values[key], fallback);
        const processed = new Set();

        for (const key of Object.keys(values)) {
            if (processed.has(key) || !has(key)) {
                continue;
            }

            if (key === 'x' || key === 'y' || key === 'z') {
                if (!explicitTranslate) {
                    operations.translate3d = [number('x'), number('y'), number('z')];
                }
                processed.add('x');
                processed.add('y');
                processed.add('z');
            } else if (key === 'translateX' || key === 'translateY' || key === 'translateZ') {
                operations[key] = [number(key)];
            } else if (key === 'rotate3DX' || key === 'rotate3DY' || key === 'rotate3DZ' || key === 'rotate3DAngle') {
                if (rotate3d) {
                    operations.rotate3d = [number('rotate3DX'), number('rotate3DY'), number('rotate3DZ'), number('rotate3DAngle')];
                    ['rotate3DX', 'rotate3DY', 'rotate3DZ', 'rotate3DAngle'].forEach(name => processed.add(name));
                }
            } else if (key === 'rotate' || key === 'rotateX' || key === 'rotateY' || key === 'rotateZ') {
                if (!rotate3d) {
                    operations[key] = [number(key)];
                }
            } else if (key === 'scale3DX' || key === 'scale3DY' || key === 'scale3DZ') {
                if (scale3d) {
                    operations.scale3d = [number('scale3DX', 1), number('scale3DY', 1), number('scale3DZ', 1)];
                    ['scale3DX', 'scale3DY', 'scale3DZ'].forEach(name => processed.add(name));
                }
            } else if (key === 'scale' || key === 'scaleX' || key === 'scaleY' || key === 'scaleZ') {
                if (!scale3d) {
                    operations[key] = [number(key, 1)];
                }
            } else if (key === 'skewX' || key === 'skewY') {
                if (skew) {
                    operations.skew = [number('skewX'), number('skewY')];
                    processed.add('skewX');
                    processed.add('skewY');
                } else {
                    operations[key] = [number(key)];
                }
            } else if (key === 'perspective') {
                operations.perspective = [number(key)];
            }
        }

        return operations;
    }

    static getOrderedTransformKeys(tmodel, operations) {
        const explicit = tmodel.val?.('transformOrder') ?? tmodel.actualValues?.transformOrder;
        const names = tmodel.originalTargetNames ?? Object.keys(tmodel.targets ?? {});
        let orderMap;

        if (Array.isArray(explicit) && explicit.length) {
            orderMap = Object.fromEntries(explicit.map((name, index) => [name, index]));

            if (orderMap.translate !== undefined) {
                for (const name of ['translate3d', 'translateX', 'translateY', 'translateZ']) {
                    orderMap[name] ??= orderMap.translate;
                }
            }
        } else if (TModelUtil.shouldUseImplicitTransformOrder(tmodel, names)) {
            if (tmodel.originalTargetNames && tmodel.implicitTransformOrderVersion === tmodel.targetsVersion && tmodel.implicitTransformOrderMap) {
                orderMap = tmodel.implicitTransformOrderMap;
            } else {
                orderMap = TModelUtil.buildImplicitTransformOrderMap(names);
                if (tmodel.originalTargetNames) {
                    tmodel.implicitTransformOrderMap = orderMap;
                    tmodel.implicitTransformOrderVersion = tmodel.targetsVersion;
                }
            }
        }

        orderMap ||= TargetData.transformOrder;
        return Object.keys(operations).sort((a, b) => (orderMap[a] ?? 999) - (orderMap[b] ?? 999));
    }

    static getTransformOperations(tmodel, values) {
        const operations = TModelUtil.getTransformOperationMap(values);
        return TModelUtil.getOrderedTransformKeys(tmodel, operations).map(name => ({ name, args: operations[name] }));
    }

    static getTransformString(tmodel, values) {
        return TModelUtil.getTransformOperations(tmodel, values)
            .filter(({ name }) => name !== 'perspective' || !TModelUtil.usesDomPerspective(tmodel)).map(({ name, args }) => {
            if (name === 'translate3d') {
                return `translate3d(${args.map(value => `${value}px`).join(', ')})`;
            }
            if (name === 'rotate3d') {
                return `rotate3d(${args[0]}, ${args[1]}, ${args[2]}, ${args[3]}deg)`;
            }
            if (name === 'scale3d') {
                return `scale3d(${args.join(', ')})`;
            }
            if (name === 'skew') {
                return `skew(${args[0]}deg, ${args[1]}deg)`;
            }
            const unit = name.startsWith('translate') || name === 'perspective' ? 'px' :
                name.startsWith('rotate') || name.startsWith('skew') ? 'deg' : '';
            return `${name}(${args[0]}${unit})`;
        }).join(' ');
    }

    static calcAbsolutePositionFromDom(tmodel) {
        if (!tmodel.hasDom()) {
            return;
        }

        const rect = tmodel.$dom.getBoundingClientRect();
        const absX = Math.floor(rect.left);
        const absY = Math.floor(rect.top);

        if (absX !== Math.floor(tmodel.absX) || absY !== Math.floor(tmodel.absY)) {
            tmodel.absX = rect.left;
            tmodel.absY = rect.top;
            tmodel.markLayoutDirty('islandAbsXY');
        }

        const size = tmodel.domIslandSize;

        if (!size || size.width !== rect.width || size.height !== rect.height) {
            tmodel.domIslandSize = {
                width: rect.width,
                height: rect.height
            };

            const now = TUtil.now();
            tmodel.domWidthTimestamp = now;
            tmodel.domHeightTimestamp = now;

            tmodel.markLayoutDirty('islandDimensions');
        }
    }

}

export { TModelUtil };