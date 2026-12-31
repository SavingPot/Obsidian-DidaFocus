import { suppressNextClickAfterDrag } from "./views/taskDragGesture";

/**
 * 通用 Ctrl/Cmd 框选手势：在宿主容器捕获阶段拦截 mousedown，
 * 拖拽期间绘制固定定位选框，松手时把与选框相交的元素 key 交给宿主的 onSelect。
 * 日历视图与项目时间线共用同一套阈值、Esc/失焦清理与合成 click 抑制逻辑。
 */
export interface SelectionMarqueeRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

export interface SelectionMarqueeOptions {
    getDoc: () => Document | null | undefined;
    /** 拖拽期间加 activeClass 的容器（通常为任务视图外壳或时间线窗口）。 */
    getActiveTarget: () => HTMLElement | null | undefined;
    /** 查询可选元素的容器（如任务视图内容宿主或时间线内容区）。 */
    getItemsRoot: () => ParentNode | null | undefined;
    itemSelector: string;
    /** 只有从该容器内按下才启动框选；用于排除工具栏/标题栏等区域。 */
    surfaceSelector: string;
    canStart?: (event: MouseEvent) => boolean;
    /** 可选：返回当前有效任务 key 集合；不在集合内的元素不会被选中。 */
    getValidKeys?: () => Set<string> | null | undefined;
    onSelect: (keys: string[]) => void;
    activeClass?: string;
    boxClass?: string;
    ignoreSelector?: string;
    dragThresholdPx?: number;
}

export interface SelectionMarqueeController {
    handleMouseDown(event: MouseEvent): void;
    cancel(): void;
}

const DEFAULT_IGNORE_SELECTOR = "input, textarea, button, [contenteditable='true']";

export function normalizeSelectionMarqueeRect(startX: number, startY: number, endX: number, endY: number): SelectionMarqueeRect {
    return {
        left: Math.min(startX, endX),
        top: Math.min(startY, endY),
        right: Math.max(startX, endX),
        bottom: Math.max(startY, endY)
    };
}

export function selectionMarqueeRectsIntersect(a: SelectionMarqueeRect, b: SelectionMarqueeRect): boolean {
    return !(b.right <= a.left || b.left >= a.right || b.bottom <= a.top || b.top >= a.bottom);
}

export function createSelectionMarquee(options: SelectionMarqueeOptions): SelectionMarqueeController {
    const activeClass = options.activeClass || "is-selection-marquee-active";
    const boxClass = options.boxClass || "dida-selection-marquee-box";
    const ignoreSelector = options.ignoreSelector || DEFAULT_IGNORE_SELECTOR;
    const dragThresholdPx = options.dragThresholdPx ?? 4;
    let cancelActive: (() => void) | null = null;

    const handleMouseDown = (event: MouseEvent): void => {
        if (cancelActive) return;
        if (options.canStart && !options.canStart(event)) return;
        if (event.button !== 0) return;
        if (!(event.ctrlKey || event.metaKey || event.shiftKey)) return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;
        if (target.closest(ignoreSelector)) return;
        if (!target.closest(options.surfaceSelector)) return;
        // 捕获阶段截断，避免点到任务块触发拖拽/缩放，或点到空白区域创建草稿。
        event.preventDefault();
        event.stopPropagation();
        if (!(event.ctrlKey || event.metaKey)) return;

        const doc = options.getDoc() || target.ownerDocument || document;
        const win = doc.defaultView || window;
        const activeTarget = options.getActiveTarget();
        const startX = event.clientX;
        const startY = event.clientY;
        let lastX = startX;
        let lastY = startY;
        let moved = false;
        let finished = false;
        let boxEl: HTMLElement | null = null;

        const collectKeysInRect = (rect: SelectionMarqueeRect): string[] => {
            const root = options.getItemsRoot();
            if (!root || !root.querySelectorAll) return [];
            const validKeys = options.getValidKeys?.();
            const keys: string[] = [];
            const seen = new Set<string>();
            root.querySelectorAll<HTMLElement>(options.itemSelector).forEach((el) => {
                const key = el.getAttribute("data-task-key") || "";
                if (!key || seen.has(key)) return;
                if (validKeys && !validKeys.has(key)) return;
                const elRect = el.getBoundingClientRect();
                if (elRect.width <= 0 || elRect.height <= 0) return;
                const itemRect: SelectionMarqueeRect = {
                    left: elRect.left,
                    top: elRect.top,
                    right: elRect.right,
                    bottom: elRect.bottom
                };
                if (!selectionMarqueeRectsIntersect(itemRect, rect)) return;
                seen.add(key);
                keys.push(key);
            });
            return keys;
        };

        const cleanup = (apply: boolean) => {
            if (finished) return;
            finished = true;
            doc.removeEventListener("mousemove", onMouseMove, true);
            doc.removeEventListener("mouseup", onMouseUp, true);
            win.removeEventListener("keydown", onKeyDown, true);
            win.removeEventListener("blur", onWindowBlur);
            cancelActive = null;
            activeTarget?.classList.remove(activeClass);
            boxEl?.remove();
            boxEl = null;
            if (apply && moved) {
                const keys = collectKeysInRect(normalizeSelectionMarqueeRect(startX, startY, lastX, lastY));
                if (keys.length) options.onSelect(keys);
                suppressNextClickAfterDrag(doc);
            }
        };
        const onMouseMove = (moveEvent: MouseEvent) => {
            lastX = moveEvent.clientX;
            lastY = moveEvent.clientY;
            if (!moved) {
                if (Math.hypot(lastX - startX, lastY - startY) < dragThresholdPx) return;
                moved = true;
                activeTarget?.classList.add(activeClass);
                boxEl = doc.createElement("div");
                boxEl.className = boxClass;
                doc.body.appendChild(boxEl);
            }
            const rect = normalizeSelectionMarqueeRect(startX, startY, lastX, lastY);
            if (boxEl) {
                boxEl.style.left = `${rect.left}px`;
                boxEl.style.top = `${rect.top}px`;
                boxEl.style.width = `${rect.right - rect.left}px`;
                boxEl.style.height = `${rect.bottom - rect.top}px`;
            }
        };
        const onMouseUp = (upEvent: MouseEvent) => {
            lastX = upEvent.clientX;
            lastY = upEvent.clientY;
            cleanup(true);
        };
        const onKeyDown = (keyEvent: KeyboardEvent) => {
            if (keyEvent.key !== "Escape" && keyEvent.keyCode !== 27) return;
            keyEvent.preventDefault();
            keyEvent.stopImmediatePropagation();
            cleanup(false);
            suppressNextClickAfterDrag(doc);
        };
        const onWindowBlur = () => cleanup(false);
        cancelActive = () => cleanup(false);
        doc.addEventListener("mousemove", onMouseMove, true);
        doc.addEventListener("mouseup", onMouseUp, true);
        win.addEventListener("keydown", onKeyDown, true);
        win.addEventListener("blur", onWindowBlur);
    };

    return {
        handleMouseDown,
        cancel: () => cancelActive?.()
    };
}
