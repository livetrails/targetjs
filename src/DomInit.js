import { $Dom } from "./$Dom.js";
import { TUtil } from "./TUtil.js";
import { tRoot, App, getTModelById } from "./App.js";
import { TargetData } from "./TargetData.js";

/**
 * 
 * Map and bind dom elements to model structures
 */
class DomInit {
    static initCacheDoms(visibleList) {
        const elements = tRoot().$dom.queryAll('[tgjs]');

        const visibleByOid = new Map();

        visibleList.forEach(tmodel => {
            tmodel.$dom = null;

            if (tmodel.type !== 'BI') {
                visibleByOid.set(tmodel.oid, tmodel);
            }
        });

        const newVisibles = [];

        for (const element of elements) {
            const id = element.getAttribute("id");

            let tmodel = getTModelById(id);

            if (tmodel) {
                tmodel.$dom = new $Dom(element);

                if (!visibleByOid.has(tmodel.oid)) {
                    newVisibles.push(tmodel);
                }
            } else {
                $Dom.detach(element);
            }
        }

        return newVisibles;
    }
    
    static mount(tmodel, elemTarget) {
        if (elemTarget !== undefined) {
            const $dom = DomInit.normalizeElementTarget(elemTarget);
                            
            if ($dom) { 
                if (tmodel.$dom?.exists()) {
                    if (tmodel.domState) {
                        DomInit.restoreDomState(tmodel.$dom.element, tmodel.domState);
                    } else {
                        tmodel.$dom.detach();
                    }
                }
                tmodel.domState = DomInit.snapshotDomState($dom.element);                
                tmodel.targets.$dom = $dom;
                tmodel.val('$dom', $dom);
                
                const tag = $dom.getTagName().toLowerCase();

                const patch = {};
                
                if (tmodel.val('element') !== tag) {
                    patch.element = tag;
                }
                    
                patch.position = $dom.getStyleValue('position') || 'relative';
                patch.sourceDom = true;
                
                patch.domIsland = true;

                if (!TUtil.isDefined(tmodel.targets.reuseDomDefinition)) {
                    patch.reuseDomDefinition = true;
                    patch.domHolder = true;

                    if (!TUtil.isDefined(tmodel.targets.excludeXYCalc)) {
                        patch.excludeXYCalc = true;
                    }
                    if (!TUtil.isDefined(tmodel.targets.x) && !TUtil.isDefined(tmodel.targets.excludeX)) {
                        patch.excludeX = true;
                    }
                    if (!TUtil.isDefined(tmodel.targets.y) && !TUtil.isDefined(tmodel.targets.excludeY)) {
                        patch.excludeY = true;
                    }
                }

                tmodel.addTargets(patch);             

                const id = $dom.getId();
                if (id && id !== tmodel.oid) {
                    tmodel.domId = id;
                } else if (!id) {
                   const newId = `tgjs-${tmodel.oid}`;
                    $dom.ensureId(newId);
                    tmodel.domId = newId;
                }
                
                $dom.attr('tgjs-oid', tmodel.oid);
                $dom.attr('tgjs', 'true');
                tmodel.$dom = undefined;
            }
        }
    }

    static initPageDoms($dom) {
        const explodeSourceElements = new WeakSet();
        
        const elementToModel = new Map();

        const elements = $dom.queryAll('*');
        
        for (let element of elements) {
            if (explodeSourceElements.has(element.parentElement)) {
                explodeSourceElements.add(element);
                continue;
            }
            
            let newModel;
            const attrs = Array.from(element.attributes);
                        
            const isTargetElement = attrs.some(attr => attr.name === 'tg' || attr.name.startsWith('tg-'));

    
            const attributeSet = {};

            if (isTargetElement) {
                for (let attr of attrs) {
                    if (attr.name.startsWith("tg-")) {
                        const rawKey = attr.name.slice(3);
                        const key = TargetData.toCanonicalKey(rawKey);
                        
                        const rawValue = attr.value.trim();
                                                
                        let value = DomInit.parseString(rawValue);
                                                
                        attributeSet[key] = value;                                           
                    } else if (attr.name === 'tg') {
                        attributeSet[attr.name] = true; 
                    }
                }
            }
            
            const parentEl = element.parentElement;
            const parentModel = elementToModel.get(parentEl);
            
            let id;
            
            if (Object.keys(attributeSet).length > 0) {
                id = element.getAttribute('id');
                
                if (!id && !parentModel) {
                    id = App.getOid('blank').oid;
                    element.setAttribute('id', id);
                }  

                if (!element.getAttribute('tgjs')) {
                    element.setAttribute('tgjs', true);
                }
                 
               newModel = {
                    id,
                    element: element.tagName.toLowerCase(),
                    $dom: new $Dom(element),
                    ...attributeSet
                }; 
            }  
            
            if (newModel && Object.keys(newModel).some(key => /^explodeChildren\$*$/i.test(key))) {
                explodeSourceElements.add(element);
            }

            if (parentModel) {
                if (!newModel) {
                    newModel = {
                        textOnly: false,
                        html: element.outerHTML,
                        $dom: new $Dom(element)
                    };
                }
                
                
                const childrenKey = DomInit.getChildrenKey(parentModel);
                
                if (childrenKey) {
                    if (Array.isArray(parentModel[childrenKey].value)) {
                        parentModel[childrenKey].value.push(newModel);
                    } else if (typeof parentModel[childrenKey] === 'string' || typeof parentModel[childrenKey] === 'number') {
                        parentModel[childrenKey] = {
                            cycles: TUtil.isNumber(+parentModel[childrenKey]) ? +parentModel[childrenKey] : 1,
                            value: [ newModel ]
                        };
                    } else if (typeof parentModel[childrenKey] === 'object') {
                        parentModel[childrenKey].value = [ newModel ];
                    }

                } else {
                    parentModel.children$ = {
                        cycles: 1,
                        value: [ newModel ]
                    };
                }

                elementToModel.set(element, newModel);

            } else if (newModel) {
                elementToModel.set(element, newModel);
            }
        }
                
        const invisibleList = [];
        for (const value of elementToModel.values()) {
            const parentEl = value.$dom.element.parentElement;
            const parentModel = elementToModel.get(parentEl);
                        
            if (parentModel) {
                value.$dom.detach();
                delete value.$dom; 
                value.otype = value.id || (parentModel.id || parentModel.otype || App.getOid('blank').oid) + "_";
                delete value.id;
                value.sourceDom = true;
                value.domParent = !TUtil.isDefined(value.domParent) ? function() { return this.getParent(); } : value.domParent;
            } else {
                value.domHolder = !TUtil.isDefined(value.domHolder) ? true : value.domHolder; 
                value.sourceDom = true;
                
                tRoot().addChild(value);
                
                if (value.isVisible === false) {
                    invisibleList.push({ $dom: value.$dom, tmodel: tRoot().getLastChild() });
                }
            }
        }
        
        invisibleList.forEach(({ $dom, tmodel }) => {
            if ($dom.exists() && !tmodel.hasChildren()) {
                $dom.detach();
                tmodel.val('requiresDom', false);
            }
        });
    }
    
    static getChildrenKey(obj) {
        return Object.keys(obj).find(key => /^(children|addChildren)\$*$/i.test(key)) ?? null;
    }
    
    static parseString(rawValue) {
        if (typeof rawValue !== 'string') {
            return rawValue;
        }

        const trimmed = rawValue.trim();
        // A closing parenthesis separates parameter-list whitespace from whitespace before =>.
        const isArrow = /^(?:\([\w\s,]*\)|[ \t]*(?:async\s+)?\w+)\s*=>\s*\S/m.test(trimmed);

        // Check the delimiters in order without retrying the body for every possible parameter list.
        const functionStart = trimmed.search(/^function\s*\(/m);
        const bodyStart = functionStart < 0 ? -1 : trimmed.slice(functionStart).search(/\)\s*\{/);
        const isFunction = isArrow || (bodyStart >= 0 && /\}$/m.test(trimmed.slice(functionStart + bodyStart)));
        const isObject = /^(\{[\s\S]*\}|\[[\s\S]*\])$/.test(trimmed);
        const containsCode = ['return', 'setTarget', 'TargetJS.', 'addChild', 'addSibling', 'activateTarget', 'removeChild', 'removeAll'].some(keyword => trimmed.includes(keyword));
        
        if (!isObject && !isFunction && containsCode) {
            try {
                return new Function(trimmed);
            } catch {
            }
        }

        if (isObject || isFunction) {
            try {
                return eval(`(${trimmed})`);
            } catch {}
        }
    
        try {
            return JSON.parse(trimmed);
        } catch {
        }

        return rawValue;
    }
    
    static snapshotDomState(element) {
        if (!element || element.nodeType !== 1) {
            return;
        }


        const attrs = {};
        for (const { name, value } of Array.from(element.attributes)) {
            attrs[name] = value;
        }

        const styleAttr = element.getAttribute("style");
        const html = element.innerHTML;

        return { attrs, styleAttr, html };
    }
    
    static restoreDomState(element, domState) {
        if (!element || element.nodeType !== 1 || !domState) {
            return;
        }

        const { attrs: originalAttrs, styleAttr: originalStyleAttr } = domState;

        for (const {name} of Array.from(element.attributes)) {
            if (!(name in originalAttrs)) {
                element.removeAttribute(name);
            }
        }

        for (const [name, value] of Object.entries(originalAttrs)) {
            if (element.getAttribute(name) !== value) {
                element.setAttribute(name, value);
            }
        }

        if (!originalStyleAttr) {
          element.removeAttribute("style");
        } else {
          element.setAttribute("style", originalStyleAttr);
        }
        
        element.innerHTML = domState.html;
    }
    
    static normalizeElementTarget(elemTarget) {
        if (elemTarget instanceof $Dom) {
            return elemTarget;
        }
        if (elemTarget instanceof Element) {
            return new $Dom(elemTarget);
        }

        if (typeof elemTarget === 'string') {
            const el = $Dom.querySelector(elemTarget);
            return el ? new $Dom(el) : null;
        }
        return null;
    }
}

export { DomInit };