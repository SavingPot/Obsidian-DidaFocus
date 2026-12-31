import DidaFocusPlugin from "../main";
import { MessageKey, MessageParams } from "../i18n";
import { getVisibleViewport } from "../viewport";
import { attachTaskDrag, suppressNextClickAfterDrag as suppressClickAfterGesture, TaskDragGestureHandlers } from "./taskDragGesture";
import {
    clampMinutes,
    computeTimeGridResizeDates,
    getTimeGridRange,
    getTimeGridTaskRange,
    getTimeGridTaskRangeLabel,
    gridStartMinutes,
    isPointTimeGridTask,
    MIN_TIME_BLOCK_MINUTES,
    snapMinutes,
    TIME_GRID_STEP_MINUTES
} from "../timeGrid";

export interface TimeBlockGestureHost {
    plugin: DidaFocusPlugin;
    getContainerEl(): HTMLElement;
    getSelectedDate(): Date | null;
    getRelativeDayLabelOptions(): any;
    formatClockMinutes(minutes: number): string;
    t(key: MessageKey, params?: MessageParams): string;
    renderTaskList(): void | Promise<any>;
}

/** 时间块手势控制器：鼠标/触摸双通道拖拽、缩放把手、落点辅助线、取消时间提示。 */
export class TimeBlockGestureController {
    private timeDropGuideStart: HTMLElement | null = null;
    private timeDropGuideEnd: HTMLElement | null = null;
    private timeDropGuideStartLabel: HTMLElement | null = null;
    private timeDropGuideEndLabel: HTMLElement | null = null;

    constructor(private host: TimeBlockGestureHost) {}

    private get plugin(): DidaFocusPlugin { return this.host.plugin; }
    private get containerEl(): HTMLElement { return this.host.getContainerEl(); }
    private get selectedDate(): Date | null { return this.host.getSelectedDate(); }

    private getRelativeDayLabelOptions(): any {
        return this.host.getRelativeDayLabelOptions();
    }

    private formatClockMinutes(minutes: number): string {
        return this.host.formatClockMinutes(minutes);
    }

    private t(key: MessageKey, params?: MessageParams): string {
        return this.host.t(key, params);
    }

    private renderTaskList(): void {
        void this.host.renderTaskList();
    }

    /** 拖拽/缩放松手后的合成 click 吞掉，避免顺带触发块的点击行为。 */
    suppressNextClickAfterDrag() {
        suppressClickAfterGesture();
    }

    /**
     * 时间块拖动 / 缩放的手势入口（委托给共享的 `attachTaskDrag`，日视图与时间线保持同一手势语义）。
     */
    attachBlockDrag(
        el: HTMLElement,
        handlers: TaskDragGestureHandlers,
        signal?: AbortSignal
    ): void {
        attachTaskDrag(el, handlers, signal);
    }

    calculateMinutesFromY(clientY: number, gridRect: DOMRect, startHour: number = 0): number {
        const topY = Math.max(gridRect.top, Math.min(gridRect.bottom, clientY));
        const relativeTop = topY - gridRect.top;
        const topPct = (relativeTop / gridRect.height) * 100;
        return gridStartMinutes((topPct / 100) * 1440, startHour);
    }

    /**
     * 拖动 / 缩放任务时，在时间网格上画出起点与终点的水平辅助线（带时刻标签），
     * 明确显示松手后时间会被设成多少。startY / endY 为视口坐标；
     * 线跨越整个网格宽度，超出网格可见范围时单独隐藏；任务真实边界超出当前
     * 显示窗口（跨逻辑日被裁剪）时，该端边界不是可设置的时刻，也不显示。
     */
    updateTimeDropGuides(
        grid: HTMLElement | null,
        startY: number,
        endY: number,
        startMinutes: number,
        endMinutes: number,
        boundaryVisibility?: { hideStart?: boolean; hideEnd?: boolean }
    ): void {
        if (!grid) {
            this.hideTimeDropGuides();
            return;
        }
        const rect = grid.getBoundingClientRect();
        if (!rect.height) {
            this.hideTimeDropGuides();
            return;
        }
        if (!this.timeDropGuideStart || !this.timeDropGuideEnd) {
            this.hideTimeDropGuides();
            this.timeDropGuideStart = document.body.createDiv("dida-time-block-drop-guide dida-time-block-drop-guide-start");
            this.timeDropGuideStartLabel = this.timeDropGuideStart.createSpan("dida-time-block-drop-guide-label is-above");
            this.timeDropGuideEnd = document.body.createDiv("dida-time-block-drop-guide dida-time-block-drop-guide-end");
            this.timeDropGuideEndLabel = this.timeDropGuideEnd.createSpan("dida-time-block-drop-guide-label is-below");
        }
        const vp = getVisibleViewport(document, window);
        const viewTop = Math.max(rect.top, vp.top);
        const viewBottom = Math.min(rect.bottom, vp.bottom);
        const place = (line: HTMLElement | null, label: HTMLElement | null, y: number, minutes: number, hide?: boolean) => {
            if (!line || !label) return;
            const visible = !hide && y >= viewTop && y <= viewBottom;
            line.classList.toggle("is-hidden", !visible);
            if (!visible) return;
            line.setCssStyles({ left: `${rect.left}px`, width: `${rect.width}px`, top: `${y}px` });
            label.textContent = this.formatClockMinutes(minutes);
        };
        place(this.timeDropGuideStart, this.timeDropGuideStartLabel, startY, startMinutes, boundaryVisibility?.hideStart);
        place(this.timeDropGuideEnd, this.timeDropGuideEndLabel, endY, endMinutes, boundaryVisibility?.hideEnd);
    }

    hideTimeDropGuides(): void {
        if (this.timeDropGuideStart) this.timeDropGuideStart.remove();
        if (this.timeDropGuideEnd) this.timeDropGuideEnd.remove();
        this.timeDropGuideStart = null;
        this.timeDropGuideEnd = null;
        this.timeDropGuideStartLabel = null;
        this.timeDropGuideEndLabel = null;
    }

    /** 已设置时间的任务拖到时间网格上方的「未设置时间」区域即取消时间设置。 */
    isTimeBlockCancelDropPoint(grid: HTMLElement | null, clientX: number, clientY: number): boolean {
        if (!grid) return false;
        const rect = grid.getBoundingClientRect();
        if (rect.width <= 0) return false;
        const toleranceX = Math.min(24, rect.width * 0.1);
        return clientY <= rect.top
            && clientX >= rect.left - toleranceX
            && clientX <= rect.right + toleranceX;
    }

    /** 时间网格上方的取消时间落点提示：松手后任务转为全天（未设置时间）。 */
    createTimeBlockCancelDropHint(): HTMLElement {
        const hint = document.body.createDiv("dida-time-block-cancel-drop-hint");
        hint.createSpan({
            cls: "dida-time-block-cancel-drop-hint-text",
            text: this.t("taskView.timeBlockCancelTimeHint")
        });
        return hint;
    }

    /** 让取消提示贴着指针移动（优先显示在指针右上方，贴近视口边缘时自动翻转并夹在视口内）。 */
    positionTimeBlockCancelDropHint(hint: HTMLElement, clientX: number, clientY: number): void {
        hint.addClass("is-visible");
        const margin = 8;
        const gap = 14;
        const vp = getVisibleViewport(hint.ownerDocument || document, window);
        const viewportLeft = vp.left;
        const viewportTop = vp.top;
        const viewportWidth = vp.width;
        const viewportHeight = vp.height;
        const hintWidth = hint.offsetWidth || 210;
        const hintHeight = hint.offsetHeight || 42;
        let left = clientX + gap;
        if (viewportWidth > 0 && left + hintWidth > viewportLeft + viewportWidth - margin) {
            left = clientX - gap - hintWidth;
        }
        left = viewportWidth > 0
            ? Math.min(Math.max(viewportLeft + margin, left), Math.max(viewportLeft + margin, viewportLeft + viewportWidth - margin - hintWidth))
            : Math.max(margin, left);
        let top = clientY - gap - hintHeight;
        if (top < viewportTop + margin) top = clientY + gap;
        top = viewportHeight > 0
            ? Math.min(Math.max(viewportTop + margin, top), Math.max(viewportTop + margin, viewportTop + viewportHeight - margin - hintHeight))
            : Math.max(margin, top);
        hint.setCssStyles({
            left: `${Math.round(left)}px`,
            top: `${Math.round(top)}px`
        });
    }

    makeTaskBlockResizable(
        block: HTMLElement,
        task: any,
        timeLabel: HTMLElement,
        windowStart: number,
        segment: { start: number; end: number }
    ) {
        const pointSource = isPointTimeGridTask(task);
        const pointTimeOffset = pointSource ? segment.end : 0;
        // 单点时间块顶边对齐时刻线、本身没有真实起止端；同样给上下拖拽条，
        // 拖拽后按新的起止时刻渲染为时间段任务（上把手向上延展开始，下把手向下延展结束）。
        const topHandle = pointSource
            ? (pointTimeOffset >= MIN_TIME_BLOCK_MINUTES
                ? block.createDiv("dida-time-block-resize-handle dida-time-block-resize-top")
                : null)
            : (segment.start > 0 ? block.createDiv("dida-time-block-resize-handle dida-time-block-resize-top") : null);
        const bottomHandle = pointSource
            ? (pointTimeOffset + MIN_TIME_BLOCK_MINUTES <= 1440
                ? block.createDiv("dida-time-block-resize-handle dida-time-block-resize-bottom")
                : null)
            : (segment.end < 1440 ? block.createDiv("dida-time-block-resize-handle dida-time-block-resize-bottom") : null);
        let resizing = false;
        let activeHandle: "top" | "bottom" | null = null;
        let startY = 0;
        let startHeight = 0;
        let startTop = 0;
        let startScrollTop = 0;
        let lastClientY: number | null = null;
        let scrollListener: (() => void) | null = null;
        const initialPointClass = block.classList.contains("is-point-time");
        const initialTopStyle = block.style.top;
        const initialHeightStyle = block.style.height;
        const initialTimeLabelText = timeLabel ? timeLabel.textContent || "" : "";
        let pointPreviewRange: { startOffset: number; endOffset: number } | null = null;
        let pointPreviewActive = false;
        let rangePointPreviewOffset: number | null = null;
        const isShortRangeTask = !pointSource && (segment.end - segment.start) < 30;
        const scrollHost = (this.containerEl.children[1]) as HTMLElement | null;
        const resizeGrid = block.closest(".dida-time-block-time-grid") as HTMLElement | null;
        const labelOptions = this.getRelativeDayLabelOptions();

        const getScrollDelta = () => (scrollHost ? scrollHost.scrollTop - startScrollTop : 0);
        const getPointPreviewDates = (range: { startOffset: number; endOffset: number }) => ({
            start: new Date(windowStart + range.startOffset * 60000),
            due: new Date(windowStart + range.endOffset * 60000)
        });
        const clockMinutesFromOffset = (offset: number, startHour: number) => {
            let minutes = snapMinutes(offset + startHour * 60);
            if (minutes >= 1440) minutes -= 1440;
            if (minutes < 0) minutes = 0;
            return minutes;
        };

        const updateTimeLabel = (): { startMin: number; endMin: number; hideStart: boolean; hideEnd: boolean } | null => {
            const parentHeight = block.parentElement ? block.parentElement.offsetHeight : 0;
            if (!parentHeight) return null;
            const startHour = this.plugin.settings.timeBlockStartHour || 0;
            if (pointSource) {
                if (!pointPreviewRange) {
                    const clock = clockMinutesFromOffset(pointTimeOffset, startHour);
                    if (timeLabel) timeLabel.textContent = this.formatClockMinutes(clock);
                    return { startMin: clock, endMin: clock, hideStart: false, hideEnd: true };
                }
                const previewRange = getPointPreviewDates(pointPreviewRange);
                if (timeLabel) timeLabel.textContent = getTimeGridTaskRangeLabel(previewRange, labelOptions);
                const windowEnd = windowStart + 1440 * 60000;
                return {
                    startMin: clockMinutesFromOffset(pointPreviewRange.startOffset, startHour),
                    endMin: clockMinutesFromOffset(pointPreviewRange.endOffset, startHour),
                    hideStart: previewRange.start.getTime() < windowStart || previewRange.start.getTime() > windowEnd,
                    hideEnd: previewRange.due.getTime() < windowStart || previewRange.due.getTime() > windowEnd
                };
            }
            if (rangePointPreviewOffset !== null) {
                const pointDate = new Date(windowStart + rangePointPreviewOffset * 60000);
                if (timeLabel) timeLabel.textContent = getTimeGridTaskRangeLabel({ start: pointDate, due: pointDate }, labelOptions);
                const clock = clockMinutesFromOffset(rangePointPreviewOffset, startHour);
                return { startMin: clock, endMin: clock, hideStart: false, hideEnd: true };
            }
            const startPct = block.offsetTop / parentHeight * 100;
            const endPct = (startPct + block.offsetHeight / parentHeight * 100) / 100 * 24 * 60;
            let startMin = snapMinutes(startPct / 100 * 24 * 60 + 60 * startHour);
            let endMin = snapMinutes(endPct + 60 * startHour);
            if (startMin >= 1440) startMin -= 1440;
            if (endMin >= 1440) endMin -= 1440;
            if (startMin < 0) startMin = 0;
            if (endMin < 0) endMin = 0;
            const boundaryVisibility = { hideStart: false, hideEnd: false };
            if (activeHandle) {
                // 预览标签用与 finishResize 相同的落定公式（当前任务区间 + 被拖端偏移），
                // 避免用块几何重算时把跨天任务的开始时间裁成网格窗口起点。
                const idx = this.plugin.settings.tasks.findIndex(t => task.didaId ? t.didaId === task.didaId : t.id === task.id);
                const currentTask = idx !== -1 ? this.plugin.settings.tasks[idx] : task;
                const currentRange = getTimeGridTaskRange(currentTask);
                if (currentRange) {
                    const newStartOffset = snapMinutes((block.offsetTop / parentHeight) * 1440);
                    const newEndOffset = snapMinutes(((block.offsetTop + block.offsetHeight) / parentHeight) * 1440);
                    const previewRange = computeTimeGridResizeDates(currentRange, activeHandle, windowStart, newStartOffset, newEndOffset);
                    if (timeLabel) timeLabel.textContent = getTimeGridTaskRangeLabel(previewRange, labelOptions);
                    const windowEnd = getTimeGridRange(this.selectedDate!, startHour).end.getTime();
                    // 真实边界落在当前显示窗口外（跨逻辑日被裁剪）时，该端辅助线隐藏
                    boundaryVisibility.hideStart = previewRange.start.getTime() < windowStart || previewRange.start.getTime() > windowEnd;
                    boundaryVisibility.hideEnd = previewRange.due.getTime() < windowStart || previewRange.due.getTime() > windowEnd;
                }
            }
            return { startMin, endMin, ...boundaryVisibility };
        };

        const updateResizeGuides = () => {
            const range = updateTimeLabel();
            if (!range) return;
            const blockRect = block.getBoundingClientRect();
            const pointOnly = (pointSource && !pointPreviewRange) || (!pointSource && rangePointPreviewOffset !== null);
            this.updateTimeDropGuides(resizeGrid, blockRect.top, pointOnly ? blockRect.top : blockRect.bottom, range.startMin, range.endMin, {
                hideStart: range.hideStart,
                hideEnd: range.hideEnd
            });
        };

        const showRangePointPreview = (handle: "top" | "bottom") => {
            const idx = this.plugin.settings.tasks.findIndex(t => task.didaId ? t.didaId === task.didaId : t.id === task.id);
            const currentTask = idx !== -1 ? this.plugin.settings.tasks[idx] : task;
            const currentRange = getTimeGridTaskRange(currentTask);
            const pointDate = currentRange ? (handle === "bottom" ? currentRange.start : currentRange.due) : null;
            const parentHeight = block.parentElement ? block.parentElement.offsetHeight : 0;
            let offset = 0;
            if (pointDate) {
                offset = (pointDate.getTime() - windowStart) / 60000;
            } else if (parentHeight) {
                offset = handle === "bottom"
                    ? (block.offsetTop / parentHeight) * 1440
                    : ((block.offsetTop + block.offsetHeight) / parentHeight) * 1440;
            }
            rangePointPreviewOffset = clampMinutes(offset, 0, 1440);
            block.classList.add("is-point-time");
            if (isShortRangeTask) block.classList.remove("dida-time-block-short");
            block.style.top = `${(rangePointPreviewOffset / 1440) * 100}%`;
            block.style.height = "";
        };

        const clearRangePointPreview = () => {
            if (rangePointPreviewOffset === null) return;
            rangePointPreviewOffset = null;
            block.classList.remove("is-point-time");
            if (isShortRangeTask) block.classList.add("dida-time-block-short");
        };

        const stopResize = () => {
            resizing = false;
            activeHandle = null;
            lastClientY = null;
            block.removeClass("is-time-block-resizing");
            this.containerEl.removeClass("is-time-block-drag-active");
            if (scrollHost && scrollListener) {
                scrollHost.removeEventListener("scroll", scrollListener);
                scrollListener = null;
            }
            if (pointSource && pointPreviewActive) {
                if (initialPointClass) block.classList.add("is-point-time");
                block.style.top = initialTopStyle;
                block.style.height = initialHeightStyle;
                if (timeLabel) timeLabel.textContent = initialTimeLabelText;
                pointPreviewActive = false;
            }
            if (rangePointPreviewOffset !== null) {
                clearRangePointPreview();
                block.style.top = initialTopStyle;
                block.style.height = initialHeightStyle;
                if (timeLabel) timeLabel.textContent = initialTimeLabelText;
            }
            pointPreviewRange = null;
            this.hideTimeDropGuides();
        };

        const startResize = (clientY: number, handle: "top" | "bottom") => {
            resizing = true;
            activeHandle = handle;
            this.containerEl.addClass("is-time-block-drag-active");
            // 块的 height 带 0.2s 过渡（styles.css 的 .dida-time-block-task）：
            // 缩放中每次改高度都会滞后/回弹，下把手不跟手；拖上把手时 top 立即变、
            // height 过渡中，底边反复跳动。缩放期间禁用过渡，由 CSS 类控制。
            block.addClass("is-time-block-resizing");
            startY = clientY;
            lastClientY = clientY;
            startScrollTop = scrollHost ? scrollHost.scrollTop : 0;
            // 缩放期间滚轮滚动同样改变内容坐标，重算一次让把手跟上光标
            if (scrollHost && !scrollListener) {
                scrollListener = () => {
                    if (!resizing || lastClientY === null) return;
                    applyResize(lastClientY);
                };
                scrollHost.addEventListener("scroll", scrollListener, { passive: true });
            }
            if (pointSource) {
                pointPreviewRange = null;
                pointPreviewActive = false;
                return;
            }
            if (rangePointPreviewOffset !== null) clearRangePointPreview();
            const parentHeight = block.parentElement ? block.parentElement.offsetHeight : 0;
            if (parentHeight) {
                const stepHeight = parentHeight / (1440 / TIME_GRID_STEP_MINUTES);
                startTop = Math.round(block.offsetTop / stepHeight) * stepHeight;
                const snappedBottom = Math.round((block.offsetTop + block.offsetHeight) / stepHeight) * stepHeight;
                startHeight = Math.max(stepHeight, snappedBottom - startTop);
                block.setCssStyles({
                    top: `${startTop / parentHeight * 100}%`,
                    height: `${startHeight / parentHeight * 100}%`
                });
            } else {
                startHeight = block.offsetHeight;
                startTop = block.offsetTop;
            }
        };

        const applyResize = (clientY: number) => {
            const parentHeight = block.parentElement ? block.parentElement.offsetHeight : 0;
            if (!parentHeight) return;
            if (pointSource) {
                const parent = block.parentElement;
                if (!parent) return;
                const parentRect = parent.getBoundingClientRect();
                if (parentRect.height <= 0) return;
                const pointerOffset = snapMinutes(((clientY - parentRect.top) / parentRect.height) * 1440);
                let candidateRange: { startOffset: number; endOffset: number } | null = null;
                if (activeHandle === "top") {
                    const maxStart = pointTimeOffset - MIN_TIME_BLOCK_MINUTES;
                    if (maxStart < 0) return;
                    const startOffset = clampMinutes(pointerOffset, 0, maxStart);
                    if (startOffset < pointTimeOffset) candidateRange = { startOffset, endOffset: pointTimeOffset };
                } else if (activeHandle === "bottom") {
                    const earliestEnd = pointTimeOffset + MIN_TIME_BLOCK_MINUTES;
                    if (earliestEnd > 1440) return;
                    const endOffset = clampMinutes(pointerOffset, earliestEnd, 1440);
                    if (endOffset > pointTimeOffset) candidateRange = { startOffset: pointTimeOffset, endOffset };
                } else {
                    return;
                }
                // 15 分钟及以内仍按时间点任务处理；只有拖出更大范围才切到时间段预览。
                if (!candidateRange || candidateRange.endOffset - candidateRange.startOffset <= MIN_TIME_BLOCK_MINUTES) {
                    pointPreviewRange = null;
                    if (pointPreviewActive) {
                        pointPreviewActive = false;
                        if (initialPointClass) block.classList.add("is-point-time");
                        block.style.top = initialTopStyle;
                        block.style.height = initialHeightStyle;
                        if (timeLabel) timeLabel.textContent = initialTimeLabelText;
                    }
                    updateResizeGuides();
                    return;
                }
                pointPreviewRange = candidateRange;
                if (!pointPreviewActive) {
                    pointPreviewActive = true;
                    block.classList.remove("is-point-time");
                }
                block.setCssStyles({
                    top: `${(pointPreviewRange.startOffset / 1440) * 100}%`,
                    height: `${((pointPreviewRange.endOffset - pointPreviewRange.startOffset) / 1440) * 100}%`
                });
                updateResizeGuides();
                return;
            }
            const diff = clientY - startY + getScrollDelta();
            const stepHeight = parentHeight / (1440 / TIME_GRID_STEP_MINUTES);
            if (activeHandle === "top") {
                const fixedBottom = startTop + startHeight;
                const newTop = clampMinutes(Math.round((startTop + diff) / stepHeight) * stepHeight, 0, fixedBottom - stepHeight);
                const newHeight = fixedBottom - newTop;
                if (newHeight <= stepHeight + 0.01) {
                    showRangePointPreview("top");
                    updateResizeGuides();
                    return;
                }
                if (rangePointPreviewOffset !== null) clearRangePointPreview();
                block.setCssStyles({ top: (newTop / parentHeight) * 100 + "%" });
                block.setCssStyles({ height: (newHeight / parentHeight) * 100 + "%" });
                updateResizeGuides();
            } else if (activeHandle === "bottom") {
                const bottom = clampMinutes(Math.round((startTop + startHeight + diff) / stepHeight) * stepHeight, startTop + stepHeight, parentHeight);
                const newHeight = bottom - startTop;
                if (newHeight <= stepHeight + 0.01) {
                    showRangePointPreview("bottom");
                    updateResizeGuides();
                    return;
                }
                if (rangePointPreviewOffset !== null) clearRangePointPreview();
                block.setCssStyles({ height: (newHeight / parentHeight) * 100 + "%" });
                updateResizeGuides();
            }
        };

        const finishResize = async () => {
            if (!resizing) return;
            const handle = activeHandle;
            const pointPreview = pointSource ? pointPreviewRange : null;
            const collapsedPreview = !pointSource && rangePointPreviewOffset !== null;
            const parentHeight = block.parentElement ? block.parentElement.offsetHeight : 0;
            const newStartOffset = parentHeight ? snapMinutes((block.offsetTop / parentHeight) * 1440) : 0;
            const newEndOffset = parentHeight ? snapMinutes(((block.offsetTop + block.offsetHeight) / parentHeight) * 1440) : 0;
            stopResize();
            if (pointSource) {
                if (!pointPreview) return;
                const idx = this.plugin.settings.tasks.findIndex(t => task.didaId ? t.didaId === task.didaId : t.id === task.id);
                if (idx === -1) return;
                const current = this.plugin.settings.tasks[idx];
                const nextRange = getPointPreviewDates(pointPreview);
                current.startDate = nextRange.start.toISOString();
                current.dueDate = nextRange.due.toISOString();
                current.updatedAt = new Date().toISOString();
                this.renderTaskList();
                await this.plugin.saveSettings();
                if (this.plugin.settings.accessToken && task.didaId) {
                    try { await this.plugin.updateTaskInDidaList(current); } catch (e) { }
                }
                return;
            }
            if (parentHeight && handle) {
                const idx = this.plugin.settings.tasks.findIndex(t => task.didaId ? t.didaId === task.didaId : t.id === task.id);
                if (idx !== -1) {
                    // 基准取当前 settings 而不是渲染时的 rangeStart/rangeEnd 快照：上一次手势
                    // 保存后列表重建可能还在排队（手势期间暂停重建），快照里的日期已过时，
                    // 拿它当基准会把上一次的结果覆盖回去（先拖上把手改起始、再拖下把手，
                    // 松手后起始被拉回）。只改被拖的那一端，另一端保持当前值。
                    const current = this.plugin.settings.tasks[idx];
                    const currentRange = getTimeGridTaskRange(current);
                    if (!currentRange) return;
                    if (collapsedPreview) {
                        // 拖拽中已按时间点预览：落定为时间点任务，时间取未移动的那一端
                        // （拖下把手收起结束 → 点落在开始；拖上把手收起开始 → 点落在结束）。
                        const pointTime = handle === "bottom" ? currentRange.start : currentRange.due;
                        current.startDate = null as any;
                        current.dueDate = pointTime.toISOString();
                    } else {
                        const next = computeTimeGridResizeDates(currentRange, handle, windowStart, newStartOffset, newEndOffset);
                        const durationMinutes = Math.round((next.due.getTime() - next.start.getTime()) / 60000);
                        if (durationMinutes <= MIN_TIME_BLOCK_MINUTES) {
                            const pointTime = handle === "bottom" ? next.start : next.due;
                            current.startDate = null as any;
                            current.dueDate = pointTime.toISOString();
                        } else {
                            current.startDate = next.start.toISOString();
                            current.dueDate = next.due.toISOString();
                        }
                    }
                    current.updatedAt = new Date().toISOString();
                    // 重建列表会重置滚动位置：保持视角停留在拖动前的位置；先刷新界面，不等本地保存与远端同步
                    this.renderTaskList();
                    await this.plugin.saveSettings();
                    if (this.plugin.settings.accessToken && task.didaId) {
                        try { await this.plugin.updateTaskInDidaList(current); } catch (e) { }
                    }
                }
            }
        };

        // 把手较小且只盖在块的上下边缘，触摸时直接拖（不要求长按），靠 CSS touch-action: none 阻止滚动。
        const bindHandle = (handleEl: HTMLElement, handle: "top" | "bottom") => {
            this.attachBlockDrag(handleEl, {
                allow: () => true,
                down: (point) => startResize(point.y, handle),
                move: (point) => {
                    lastClientY = point.y;
                    applyResize(point.y);
                },
                up: (_point, dragged) => {
                    // 纯点击不落定（否则会白保存一次 + 重建列表）
                    if (!dragged) { stopResize(); return; }
                    void finishResize();
                },
                cancel: stopResize,
                longPressMs: 0,
                threshold: pointSource ? 4 : 0
            });
        };

        if (topHandle) bindHandle(topHandle, "top");
        if (bottomHandle) bindHandle(bottomHandle, "bottom");
    }
}
