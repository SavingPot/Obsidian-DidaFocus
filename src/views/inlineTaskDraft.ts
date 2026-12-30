/**
 * 内联任务草稿的通用键盘 / 外部点击交互：
 * - Enter 提交，Escape 取消；
 * - 点击草稿外部 mousedown：有标题提交，无标题丢弃；空白目标上丢弃时阻止同一事件继续派发，避免立刻新建草稿。
 * 日历时间段视图与项目时间线共用。
 */
export interface InlineTaskDraftListenerOptions {
    doc: Document;
    draftEl: HTMLElement;
    titleEl: HTMLElement;
    onCommit: () => void;
    onCancel: () => void;
    shouldIgnoreMouseDown?: (event: MouseEvent, targetEl: Element | null) => boolean;
    isBlankSurfaceTarget?: (targetEl: Element | null) => boolean;
}

export function bindInlineTaskDraftListeners(options: InlineTaskDraftListenerOptions): () => void {
    const { doc, draftEl, titleEl, onCommit, onCancel, shouldIgnoreMouseDown, isBlankSurfaceTarget } = options;

    const onKeyDown = (event: KeyboardEvent) => {
        if (event.isComposing) return;
        if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            onCommit();
        } else if (event.key === "Escape" || event.key === "Esc") {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            onCancel();
        }
    };

    const onOutsideMouseDown = (event: MouseEvent) => {
        if (event.button !== 0) return;
        const target = event.target as Node | null;
        if (target && draftEl.contains(target)) return;
        const targetEl = event.target instanceof Element ? event.target : null;
        if (shouldIgnoreMouseDown?.(event, targetEl)) return;
        const isEmpty = !(titleEl.textContent || "").trim();
        onCommit();
        if (isEmpty && isBlankSurfaceTarget?.(targetEl)) event.stopPropagation();
    };

    titleEl.addEventListener("keydown", onKeyDown);
    doc.addEventListener("mousedown", onOutsideMouseDown, true);
    return () => {
        titleEl.removeEventListener("keydown", onKeyDown);
        doc.removeEventListener("mousedown", onOutsideMouseDown, true);
    };
}
