/**
 * 通用 FLIP 重排动画：在增量渲染前后记录/播放元素位置变化。
 * 用于日程视图（纵向任务列表）与日历视图（任务 chip / 长条 / 全天块）等
 * 文档流内重排：编辑任务改期后，被挤开的其他节点平滑滑到新位置。
 */
export interface ReorderSnapshot {
    selector: string;
    keyAttributes: string[];
    rects: Map<Element, DOMRect>;
    byKey: Map<string, DOMRect>;
    duplicateKeys: Set<string>;
}

const REORDER_SKIP_SELECTOR = [
    ".dragging",
    ".is-time-block-dragging",
    ".is-time-block-resizing",
    ".is-gesture-dragging",
    ".dida-time-block-temp",
    ".dida-time-block-drag-preview",
    ".dida-time-block-origin-placeholder",
    ".dida-pt-bar-draft"
].join(",");

function getElementKey(el: Element, keyAttributes: string[]): string | null {
    for (const attr of keyAttributes) {
        const value = el.getAttribute(attr);
        if (value) return value;
    }
    return null;
}

function cancelPreviousAnimation(el: HTMLElement): void {
    const previous = (el as any).__didaReorderAnimation as Animation | undefined;
    if (!previous) return;
    try { previous.cancel(); } catch (e) { }
    try { delete (el as any).__didaReorderAnimation; } catch (e) { (el as any).__didaReorderAnimation = undefined; }
}

/** 渲染前快照：先取消上一轮未完成的重排动画，再记录当前元素矩形与 key 索引。 */
export function captureReorderRects(
    root: ParentNode | null | undefined,
    selector: string,
    keyAttributes: string[] = ["data-task-key"]
): ReorderSnapshot | null {
    if (!root) return null;
    const elements = Array.from(root.querySelectorAll(selector)) as HTMLElement[];
    if (elements.length === 0) return null;
    const rects = new Map<Element, DOMRect>();
    const byKey = new Map<string, DOMRect>();
    const duplicateKeys = new Set<string>();
    for (const el of elements) {
        if (el.matches?.(REORDER_SKIP_SELECTOR)) continue;
        cancelPreviousAnimation(el);
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        rects.set(el, rect);
        const key = getElementKey(el, keyAttributes);
        if (!key) continue;
        if (byKey.has(key)) duplicateKeys.add(key);
        else byKey.set(key, rect);
    }
    if (rects.size === 0) return null;
    return { selector, keyAttributes, rects, byKey, duplicateKeys };
}

/** 渲染后播放 FLIP：同一节点优先按元素身份匹配，新节点按唯一 key 匹配（跨容器移动）。 */
export function playReorderRects(
    root: ParentNode | null | undefined,
    snapshot: ReorderSnapshot | null,
    duration: number = 300
): void {
    if (!root || !snapshot) return;
    const elements = Array.from(root.querySelectorAll(snapshot.selector)) as HTMLElement[];
    for (const el of elements) {
        if (el.matches?.(REORDER_SKIP_SELECTOR)) continue;
        if (typeof el.animate !== "function") continue;
        const newRect = el.getBoundingClientRect();
        if (newRect.width <= 0 || newRect.height <= 0) continue;
        let previousRect = snapshot.rects.get(el);
        if (!previousRect) {
            const key = getElementKey(el, snapshot.keyAttributes);
            if (key && !snapshot.duplicateKeys.has(key)) previousRect = snapshot.byKey.get(key);
        }
        if (!previousRect) continue;
        const dx = previousRect.left - newRect.left;
        const dy = previousRect.top - newRect.top;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;

        cancelPreviousAnimation(el);
        const animation = el.animate(
            [
                { transform: `translate(${dx}px, ${dy}px)` },
                { transform: "translate(0px, 0px)" }
            ],
            {
                duration,
                easing: "cubic-bezier(0.22, 0.61, 0.36, 1)"
            }
        );
        (el as any).__didaReorderAnimation = animation;
        const clear = () => {
            if ((el as any).__didaReorderAnimation === animation) {
                try { delete (el as any).__didaReorderAnimation; } catch (e) { (el as any).__didaReorderAnimation = undefined; }
            }
        };
        animation.addEventListener("finish", clear);
        animation.addEventListener("cancel", clear);
    }
}
