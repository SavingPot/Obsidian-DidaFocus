/**
 * 与坐标系无关的任务拖拽手势（从 TimeBlockGestureController.attachBlockDrag 抽出，供日视图与项目时间线共用）。
 *
 * 行为契约：
 * - 鼠标：mousedown 立即开始（调用 down），位移超过 threshold 才视为拖拽并调用 move；
 * - 触摸：长按 longPressMs 后激活（调用 down、震动 + `.is-block-drag-armed` 反馈，但此时还不算 moved），
 *   激活后 touchmove 才 preventDefault；激活后累计位移达到 handlers.threshold 才算 moved 并调用 move；
 *   激活但未达到阈值就松手时调用 `up(point, false)` 供宿主清理 down 创建的预览而不提交；
 *   长按生效前位移超过 touchSlop 视为页面滚动，直接 resetTouch（未 down 不回调 cancel）；
 * - 长按激活前/激活期间在 window 捕获阶段吞掉 contextmenu / selectstart，避免系统长按抢手势；
 * - touchcancel / Esc / dispose / signal abort 按「是否已激活（down 已调用）」清理并回调 cancel（不按 moved 判断）；
 * - 忽略触摸结束后 800ms 内的合成鼠标事件；拖拽结束后吞掉一次合成 click。
 *
 * 文档与窗口均取 `el.ownerDocument` / `ownerDocument.defaultView`，兼容 popout 窗口。
 * 返回幂等的 `dispose()`：移除元素监听、doc/win 监听、长按 timer 与外部 signal 的 abort 监听，
 * 已激活未结束的手势会回调一次 cancel；外部 signal abort 也会走同一个 dispose。
 */

export interface TaskDragPoint {
    x: number;
    y: number;
}

export type TaskDragSource = "mouse" | "touch";

export interface TaskDragGestureHandlers {
    allow: (target: HTMLElement, event: Event) => boolean;
    down: (point: TaskDragPoint, source: TaskDragSource) => void;
    move: (point: TaskDragPoint) => void;
    up: (point: TaskDragPoint, dragged: boolean) => void;
    cancel: () => void;
    threshold?: number;
    longPressMs?: number;
    touchSlop?: number;
}

/** 拖拽/缩放松手后的合成 click 吞掉，避免顺带触发块的点击行为。 */
export function suppressNextClickAfterDrag(doc: Document = document): void {
    const win = doc.defaultView || (typeof window !== "undefined" ? window : null);
    if (!doc || typeof doc.addEventListener !== "function") return;
    const handler = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        doc.removeEventListener("click", handler, true);
    };
    doc.addEventListener("click", handler, true);
    const timerFn = win ? win.setTimeout.bind(win) : setTimeout;
    timerFn(() => doc.removeEventListener("click", handler, true), 400);
}

export function attachTaskDrag(
    el: HTMLElement,
    handlers: TaskDragGestureHandlers,
    signal?: AbortSignal
): () => void {
    if (signal?.aborted) return () => { };

    const doc = el.ownerDocument || document;
    const win = doc.defaultView || window;
    const threshold = handlers.threshold ?? 5;
    const longPressMs = handlers.longPressMs ?? 280;
    const touchSlop = handlers.touchSlop ?? 10;

    let disposed = false;
    let mouseActive = false;
    let mouseDragged = false;
    let mouseStartX = 0;
    let mouseStartY = 0;
    let lastTouchAt = 0;
    const elementListeners: Array<{ type: string; listener: EventListener; capture: boolean }> = [];

    const on = (type: string, listener: (event: any) => void, options?: AddEventListenerOptions) => {
        if (disposed) return;
        el.addEventListener(type, listener, options);
        elementListeners.push({ type, listener: listener as EventListener, capture: !!options?.capture });
    };

    const onMouseMove = (event: MouseEvent) => {
        if (disposed || !mouseActive) return;
        if (!mouseDragged) {
            if (Math.abs(event.clientX - mouseStartX) + Math.abs(event.clientY - mouseStartY) < threshold) return;
            mouseDragged = true;
        }
        handlers.move({ x: event.clientX, y: event.clientY });
    };
    const onKeyDown = (event: KeyboardEvent) => {
        if (disposed || (event.key !== "Escape" && event.keyCode !== 27)) return;
        if (!mouseActive && !touchTracking) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (mouseActive) {
            endMouse();
            handlers.cancel();
            suppressNextClickAfterDrag(doc);
            return;
        }
        const wasActivated = touchDragging;
        resetTouch();
        if (wasActivated) handlers.cancel();
        suppressNextClickAfterDrag(doc);
    };
    const endMouse = () => {
        mouseActive = false;
        doc.removeEventListener("mousemove", onMouseMove);
        doc.removeEventListener("mouseup", onMouseUp);
        win.removeEventListener("keydown", onKeyDown, true);
    };
    const onMouseUp = (event: MouseEvent) => {
        if (disposed || !mouseActive) return;
        const wasDragged = mouseDragged;
        endMouse();
        handlers.up({ x: event.clientX, y: event.clientY }, wasDragged);
        if (wasDragged) suppressNextClickAfterDrag(doc);
    };
    on("mousedown", (event) => {
        if (disposed || mouseActive || event.button !== 0) return;
        if (Date.now() - lastTouchAt < 800) return;
        const target = event.target as HTMLElement | null;
        if (!target || !handlers.allow(target, event)) return;
        event.preventDefault();
        mouseActive = true;
        mouseDragged = false;
        mouseStartX = event.clientX;
        mouseStartY = event.clientY;
        handlers.down({ x: event.clientX, y: event.clientY }, "mouse");
        doc.addEventListener("mousemove", onMouseMove);
        doc.addEventListener("mouseup", onMouseUp);
        win.addEventListener("keydown", onKeyDown, true);
    });

    let touchTracking = false;
    /** 长按是否已激活（已调用 down）；是否真正拖动由 touchMoved 表示 */
    let touchDragging = false;
    let touchMoved = false;
    let touchStartX = 0;
    let touchStartY = 0;
    let longPressTimer: number | null = null;

    const clearLongPress = () => {
        if (longPressTimer !== null) {
            win.clearTimeout(longPressTimer);
            longPressTimer = null;
        }
    };
    const touchContextMenuBlocker = (event: Event) => {
        if (!el.isConnected) return;
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    const activateTouch = () => {
        longPressTimer = null;
        if (disposed || !touchTracking) return;
        touchDragging = true;
        el.classList.add("is-block-drag-armed");
        const activeEl = doc.activeElement as HTMLElement | null;
        if (activeEl && activeEl !== el && el.contains(activeEl) && activeEl.isContentEditable) {
            activeEl.blur();
        }
        try { win.navigator?.vibrate?.(8); } catch (e) { }
        try { win.getSelection()?.removeAllRanges(); } catch (e) { }
        win.addEventListener("contextmenu", touchContextMenuBlocker, true);
        handlers.down({ x: touchStartX, y: touchStartY }, "touch");
    };
    const resetTouch = () => {
        clearLongPress();
        touchTracking = false;
        touchDragging = false;
        touchMoved = false;
        el.classList.remove("is-block-drag-armed");
        win.removeEventListener("contextmenu", touchContextMenuBlocker, true);
        win.removeEventListener("keydown", onKeyDown, true);
    };

    on("contextmenu", (event) => {
        if (!touchTracking) return;
        event.preventDefault();
        event.stopPropagation();
    });

    on("selectstart", (event) => {
        if (!touchTracking) return;
        event.preventDefault();
    });

    on("touchstart", (event) => {
        if (disposed) return;
        lastTouchAt = Date.now();
        if (touchTracking || event.touches.length !== 1) return;
        const target = event.target as HTMLElement | null;
        if (!target || !handlers.allow(target, event)) return;
        const touch = event.touches[0];
        touchTracking = true;
        touchDragging = false;
        touchMoved = false;
        touchStartX = touch.clientX;
        touchStartY = touch.clientY;
        win.addEventListener("keydown", onKeyDown, true);
        if (longPressMs <= 0) activateTouch();
        else longPressTimer = win.setTimeout(activateTouch, longPressMs);
    }, { passive: true });

    on("touchmove", (event) => {
        if (disposed || !touchTracking) return;
        const touch = event.touches[0];
        if (!touch) return;
        if (!touchDragging) {
            if (Math.abs(touch.clientX - touchStartX) + Math.abs(touch.clientY - touchStartY) > touchSlop) {
                resetTouch();
            }
            return;
        }
        event.preventDefault();
        if (!touchMoved) {
            if (Math.abs(touch.clientX - touchStartX) + Math.abs(touch.clientY - touchStartY) < threshold) return;
            touchMoved = true;
        }
        handlers.move({ x: touch.clientX, y: touch.clientY });
    }, { passive: false });

    on("touchend", (event) => {
        if (disposed || !touchTracking) return;
        const wasActivated = touchDragging;
        const wasMoved = touchMoved;
        const touch = event.changedTouches[0];
        const point = touch
            ? { x: touch.clientX, y: touch.clientY }
            : { x: touchStartX, y: touchStartY };
        resetTouch();
        if (!wasActivated) return;
        event.preventDefault();
        // 激活后即使未达阈值也回调 up(point, false)，让宿主清理 down 阶段创建的预览而不提交
        handlers.up(point, wasMoved);
        suppressNextClickAfterDrag(doc);
    }, { passive: false });

    on("touchcancel", () => {
        if (disposed || !touchTracking) return;
        const wasActivated = touchDragging;
        resetTouch();
        if (wasActivated) handlers.cancel();
    });

    const onSignalAbort = () => dispose();

    const dispose = () => {
        if (disposed) return;
        disposed = true;
        const shouldCancel = mouseActive || touchDragging;
        if (mouseActive) endMouse();
        if (touchTracking) resetTouch();
        clearLongPress();
        for (const item of elementListeners) {
            el.removeEventListener(item.type, item.listener, item.capture);
        }
        elementListeners.length = 0;
        if (signal && typeof signal.removeEventListener === "function") {
            signal.removeEventListener("abort", onSignalAbort);
        }
        if (shouldCancel) handlers.cancel();
    };

    if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", onSignalAbort, { once: true });
    }

    return dispose;
}
