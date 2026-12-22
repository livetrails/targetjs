import { tRoot, getScreenHeight, getScreenWidth } from "./App.js";
import { TUtil } from "./TUtil.js";

// Derived layout data stays out of model snapshots and does not retain removed models.
const overflowBounds = new WeakMap();

const visibilityMargin = 20;
const geometryKeys = new Set([
    "x", "y", "width", "height", "dim", "scale", "rotate", "isIncluded", "isVisible",
    "overflow", "overflowX", "overflowY", "managesOwnScroll", "containerOverflowMode", "measuringScale"
]);

class VisibilityUtil {
    static calcVisibility(child) {
        const parent = child.getRealParent();
        const onVisibleChildrenChange = parent?.targets['onVisibleChildrenChange'] ?? false;

        if (!onVisibleChildrenChange && child.isVisible() && (child.isTargetUpdating(child.allTargetMap['x']) || child.isTargetUpdating(child.allTargetMap['y']))) {
            return true;
        }

        const domParent = child.getDomParent();
        const scale = (domParent.getMeasuringScale() || 1) * child.getMeasuringScale();

        const x = child.absX;
        const y = child.absY;
        const width = TUtil.isDefined(child.getWidth()) ? scale * child.getWidth() : 0;
        const height = TUtil.isDefined(child.getHeight()) ? scale * child.getHeight() : 0;
        const rect = VisibilityUtil.getRect(x, y, width, height, child.actualValues);
        const status = VisibilityUtil.checkVisibility(child, rect);
        status.selfVisible = status.isVisible;
        if (!status.selfVisible && child.val("isVisible") !== false && VisibilityUtil.canOverflow(child)) {
            // Brackets group rows for traversal, but don't introduce a coordinate system.
            const origin = child.type === "BI" ? parent : child;
            const bounds = VisibilityUtil.getBounds(child);
            if (bounds.items.size) {
                const clip = VisibilityUtil.getLocalClip(child, origin, scale);
                status.isVisible = !!clip && VisibilityUtil.intersectsBounds(bounds, clip);
            }
        }

        status.x = x;
        status.y = y;
        status.width = width;
        status.height = height;
        
        child.visibilityStatus = status;

        child.actualValues.viewportIsVisible = status.isVisible;
        return status.isVisible;
    }

    // Use the same centered, transformed box for a leaf and for its ancestors.
    static getRect(x, y, width, height, values, margin = visibilityMargin) {
        const rotate = values.rotate ?? 0;
        const scale = values.scale ?? 1;
        if (!rotate && scale === 1) {
            return { x: x - margin, y: y - margin, r: x + width + margin, b: y + height + margin };
        }
        const angle = rotate * Math.PI / 180;
        const cos = Math.abs(Math.cos(angle));
        const sin = Math.abs(Math.sin(angle));
        const dx = (width * cos + height * sin) * Math.abs(scale) / 2 + margin;
        const dy = (height * cos + width * sin) * Math.abs(scale) / 2 + margin;
        const cx = x + width / 2;
        const cy = y + height / 2;
        return { x: cx - dx, y: cy - dy, r: cx + dx, b: cy + dy };
    }

    static canOverflow(model) {
        return (model.allChildrenList?.length || model.childHandles?.length) &&
            !VisibilityUtil.shouldClipByAncestor(model);
    }

    static needsBoundsRefresh(model) {
        if (model.visibilityStatus?.selfVisible !== false || model.val("isVisible") === false ||
                !VisibilityUtil.canOverflow(model)) {
            return false;
        }
        // A forced-visible branch is already registered in visibleChildren.
        // Overflow cannot change its membership on the post-layout pass.
        if (model.getVisibilityState() === 1) {
            return false;
        }
        const bounds = overflowBounds.get(model);
        return !bounds || bounds.changed.size > 0;
    }

    static affectsBounds(key) {
        return geometryKeys.has(key);
    }

    // Each cache is keyed by direct child identity. Bubble the first edit
    // through any cached containing branches, including virtual brackets.
    static childChanged(host, child) {
        const bounds = overflowBounds.get(host);
        if (!bounds || (child.isLightweightChild && !bounds.gpu)) {
            return false;
        }
        const first = !bounds.changed.size;
        if (child.isLightweightChild && (child.isGpuGroup || child.logicalChildren?.length)) {
            for (const leaf of host.getGpuDescendantLeaves(child)) {
                bounds.changed.add(leaf);
            }
        } else {
            bounds.changed.add(child);
        }
        if (first) {
            VisibilityUtil.geometryChanged(host);
        }
        return first;
    }

    static geometryChanged(model) {
        if (model.bracket) {
            VisibilityUtil.childChanged(model.bracket, model);
        }
        // The real parent's list contains rows, not the synthetic top brackets.
        if (model.parent && (model.type !== "BI" || model.parent.type === "BI")) {
            VisibilityUtil.childChanged(model.parent, model);
        }
    }

    // Structural edits can change the membership or ordering of a whole batch.
    static invalidateBounds(model) {
        overflowBounds.delete(model);
        VisibilityUtil.geometryChanged(model);
    }

    // The host has already missed the clip, so boxes inside it cannot be
    // candidates. Keep only overflow and paths to overflowing descendants.
    static getBounds(host) {
        const bracket = host.type === "BI";
        const x = bracket ? host.getX() : 0;
        const y = bracket ? host.getY() : 0;
        const r = x + host.getWidth();
        const b = y + host.getHeight();
        const gpu = host.gpuChildrenEnabled && !host.particleRenderer.hasFixedCanvasViewport();
        let bounds = overflowBounds.get(host);
        if (bounds && bounds.children === host.allChildrenList && bounds.particles === host.childHandles &&
                bounds.gpu === gpu && bounds.x === x && bounds.y === y && bounds.r === r && bounds.b === b) {
            for (const child of bounds.changed) {
                VisibilityUtil.updateBounds(host, bounds, child);
            }
            bounds.changed.clear();
            return bounds;
        }

        bounds = {
            x, y, r, b, gpu, children: host.allChildrenList, particles: host.childHandles,
            items: new Map(), changed: new Set(), extent: undefined
        };
        for (const child of host.allChildrenList) {
            VisibilityUtil.updateBounds(host, bounds, child);
        }
        if (gpu) {
            for (const child of host.childHandles) {
                VisibilityUtil.updateBounds(host, bounds, child);
            }
        }
        overflowBounds.set(host, bounds);
        return bounds;
    }

    // A conservative enclosing rectangle lets a distant viewport reject
    // the entire branch. Shrinking it on each move would require a rescan.
    // Exact box checks below prevent a stale extent from producing a hit.
    static includeOverflow(bounds, rect, x = 0, y = 0) {
        if (!rect || (x + rect.x >= bounds.x && y + rect.y >= bounds.y &&
                x + rect.r <= bounds.r && y + rect.b <= bounds.b)) {
            return false;
        }
        const area = bounds.extent ??= { x: Infinity, y: Infinity, r: -Infinity, b: -Infinity };
        area.x = Math.min(area.x, x + rect.x);
        area.y = Math.min(area.y, y + rect.y);
        area.r = Math.max(area.r, x + rect.r);
        area.b = Math.max(area.b, y + rect.b);
        return true;
    }

    static updateBounds(host, bounds, child) {
        const bracket = child.type === "BI";
        const particle = child.isLightweightChild;
        if (bounds.items.delete(child) && !bounds.items.size) {
            bounds.extent = undefined;
        }
        // isVisible() would inherit the very state we are calculating.
        if (!bracket && (!child.isIncluded() || child.val("isVisible") === false)) {
            return;
        }
        const composed = particle && child.parent !== host
            ? host.particleRenderer.getComposedParticleValues(child) : undefined;
        if (composed?.isVisible === false) {
            return;
        }

        // Brackets group rows without changing their coordinate system.
        const x = bracket ? 0 : composed?.x ?? child.getX() ?? 0;
        const y = bracket ? 0 : composed?.y ?? child.getY() ?? 0;
        let box;
        if (!bracket) {
            const w = child.getWidth() ?? 0;
            const h = child.getHeight() ?? 0;
            const values = composed ?? child.actualValues;
            if (values.rotate || (values.scale ?? 1) !== 1 || x < bounds.x || y < bounds.y ||
                    x + w > bounds.r || y + h > bounds.b) {
                const rect = VisibilityUtil.getRect(x, y, w, h, values, 0);
                if (VisibilityUtil.includeOverflow(bounds, rect)) {
                    box = rect;
                }
            }
        }
        let nested;
        if (!particle && VisibilityUtil.canOverflow(child)) {
            const branch = VisibilityUtil.getBounds(child);
            if (VisibilityUtil.includeOverflow(bounds, branch.extent, x, y)) {
                nested = branch;
            }
        }
        if (box || nested) {
            bounds.items.set(child, { box, x, y, nested });
        }
    }

    // Convert all ancestor clips into one local query. Even for a large
    // particle batch the native scroll offsets are read only once per clip.
    static getLocalClip(host, origin, scale) {
        let left = -Infinity, top = -Infinity, right = Infinity, bottom = Infinity;
        let x = origin.absX, y = origin.absY;
        for (let p = host.getRealParent(); p && p !== tRoot(); p = p.getRealParent()) {
            if (!VisibilityUtil.shouldClipByAncestor(p)) {
                continue;
            }
            const clip = VisibilityUtil.getParentClip(p);
            left = Math.max(left, clip.x - x);
            top = Math.max(top, clip.y - y);
            right = Math.min(right, clip.r - x);
            bottom = Math.min(bottom, clip.b - y);
            x -= clip.x - p.absX;
            y -= clip.y - p.absY;
        }
        left = Math.max(left, -x);
        top = Math.max(top, -y);
        right = Math.min(right, getScreenWidth() - x);
        bottom = Math.min(bottom, getScreenHeight() - y);
        if (left > right || top > bottom || scale <= 0) {
            return;
        }
        return {
            x: (left - visibilityMargin) / scale, y: (top - visibilityMargin) / scale,
            r: (right + visibilityMargin) / scale, b: (bottom + visibilityMargin) / scale
        };
    }

    static intersectsBounds(bounds, clip) {
        if (!bounds.extent || !VisibilityUtil.rectsOverlap(bounds.extent, clip)) {
            return false;
        }
        for (const { box, nested, x, y } of bounds.items.values()) {
            if (box && VisibilityUtil.rectsOverlap(box, clip)) {
                return true;
            }
            if (nested && VisibilityUtil.intersectsBounds(nested, {
                x: clip.x - x, y: clip.y - y, r: clip.r - x, b: clip.b - y
            })) {
                return true;
            }
        }
        return false;
    }

    static checkVisibility(tmodel, rect) {

       while (tmodel) {
           const parent = tmodel.getRealParent();

           if (!parent || parent === tRoot()) {
               break;
           }

           if (VisibilityUtil.shouldClipByAncestor(parent)) {
               const clip = VisibilityUtil.getParentClip(parent);

               const isVisible = VisibilityUtil.rectsOverlap(rect, clip);

               if (!isVisible) {
                   return { clip, isVisible: false };
               }

               rect = VisibilityUtil.intersectRects(parent, rect, clip);
           }

           tmodel = parent;
       }
     
       const clip = VisibilityUtil.getScreenViewportRect();

       const verticalOnly = tmodel.type === "BI";
       const isVisible = VisibilityUtil.rectsOverlap(rect, clip, verticalOnly); 
        
       if (!isVisible) {
           return { clip, isVisible: false };
       }

       return { isVisible: true };
   }
    
    static getScreenViewportRect() {
        return {
            x: 0,
            y: 0,
            r: getScreenWidth(),
            b: getScreenHeight(),
            source: "screen"
        };
    }
    
    static shouldClipByAncestor(ancestor) {
        return ancestor.managesOwnScroll() ||
            VisibilityUtil.clipsOverflow(ancestor.val("overflow")) ||
            VisibilityUtil.clipsOverflow(ancestor.val("overflowX")) ||
            VisibilityUtil.clipsOverflow(ancestor.val("overflowY"));
    }

    static clipsOverflow(value) {
        return value === "hidden" || value === "auto" || value === "scroll" || value === "clip";
    }

    static getParentClip(parent) {
        const domScrollLeft = parent.$dom?.getScrollLeft() ?? 0;
        const domScrollTop = parent.$dom?.getScrollTop() ?? 0;

        return {
            x: parent.absX + domScrollLeft,
            y: parent.absY + domScrollTop,
            r: parent.absX + parent.getWidth() + domScrollLeft,
            b: parent.absY + parent.getHeight() + domScrollTop,
            source: parent
        };
    }

    static rectsOverlap(a, b, verticalOnly = false) {
        return (
            (verticalOnly || (a.x <= b.r && a.r >= b.x)) &&
            a.y <= b.b &&
            a.b >= b.y
        );
    }

    static intersectRects(parent, a, b) {
        const scrollLeft = parent.$dom?.getScrollLeft() ?? 0;
        const scrollTop = parent.$dom?.getScrollTop() ?? 0;

        return {
            x: Math.max(a.x, b.x) - scrollLeft,
            y: Math.max(a.y, b.y) - scrollTop,
            r: Math.min(a.r, b.r) - scrollLeft,
            b: Math.min(a.b, b.b) - scrollTop,
            source: b.source
        };
    }  
    
    static getUnappliedScroll(tmodel) {
        const domTop = tmodel.$dom?.getScrollTop() ?? 0;
        const domLeft = tmodel.$dom?.getScrollLeft() ?? 0;
        const modelTop = tmodel.getScrollTop() ?? 0;
        const modelLeft = tmodel.getScrollLeft() ?? 0;

        return {
            x: modelLeft - domLeft,
            y: modelTop - domTop
        };
    }
}

export { VisibilityUtil };