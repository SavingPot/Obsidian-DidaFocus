import { Platform, setTooltip } from "obsidian";
import { MessageKey, MessageParams } from "../i18n";
import { createTaskCheckbox, renderTaskTitleElement } from "../taskPresenter";
import { DidaTask } from "../types";
import { setIconElement } from "../utils";
import { getVisibleViewport } from "../viewport";
import { TaskMenuBase } from "./TaskMenuBase";

export interface TimeBlockOverflowTaskPresentation {
    color: string;
    timeLabel: string;
    parentLabel: string;
}

export interface TimeBlockOverflowPopoverHost {
    t(key: MessageKey, params?: MessageParams): string;
    getTaskPresentation(task: DidaTask): TimeBlockOverflowTaskPresentation;
    onOpenTask(task: DidaTask): void;
    onToggleTask(task: DidaTask): void;
    onTaskContextMenu?(task: DidaTask, event: MouseEvent): void;
    onClosed(popover: TimeBlockOverflowPopover): void;
}

/**
 * 日/周视图里重叠任务聚合卡片的展开面板：桌面锚定卡片弹出，手机端为底部面板 + 遮罩。
 * 复用了 TaskMenuBase 的层栈、外部点按/Esc 关闭、手机遮罩与键盘导航骨架。
 */
export class TimeBlockOverflowPopover extends TaskMenuBase {
    private closedNotified = false;

    constructor(
        private host: TimeBlockOverflowPopoverHost,
        private anchor: HTMLElement,
        private tasks: DidaTask[]
    ) {
        super();
    }

    isAnchoredTo(anchor: HTMLElement): boolean {
        return !!this.rootEl && this.anchor === anchor;
    }

    open(): void {
        const root = this.createRoot("dida-overflow-popover", this.anchor);
        root.setAttribute("role", "dialog");
        root.setAttribute("aria-label", this.host.t("taskView.timeBlockOverflowTitle", { count: this.tasks.length }));
        this.renderContent(root);
        if (Platform.isMobile) {
            root.addClass("is-mobile-sheet");
            root.setAttribute("aria-modal", "true");
            this.enableMobileBackdrop();
        } else {
            this.placeNearAnchor(root);
        }
        this.anchor.setAttribute("aria-expanded", "true");
        this.activateRoot(root);
    }

    close(): void {
        const doc = this.rootEl?.ownerDocument;
        const active = doc?.activeElement as HTMLElement | null;
        const shouldRestoreFocus = !!this.rootEl
            && !!active
            && (this.rootEl.contains(active) || active === doc?.body);
        super.close();
        if (shouldRestoreFocus && this.anchor.isConnected) {
            try {
                this.anchor.focus({ preventScroll: true });
            } catch (e) { }
        }
    }

    protected onMenuClosed(): void {
        this.anchor.setAttribute("aria-expanded", "false");
        if (this.closedNotified) return;
        this.closedNotified = true;
        this.host.onClosed(this);
    }

    private renderContent(root: HTMLElement): void {
        const grip = root.createDiv("dida-overflow-popover-grip");
        grip.setAttribute("aria-hidden", "true");

        const header = root.createDiv("dida-overflow-popover-header");
        const titleEl = header.createDiv("dida-overflow-popover-title");
        titleEl.textContent = this.host.t("taskView.timeBlockOverflowTitle", { count: this.tasks.length });

        const closeLabel = this.host.t("common.close");
        const closeBtn = header.createEl("button", { cls: "dida-overflow-popover-close" });
        closeBtn.type = "button";
        closeBtn.setAttribute("aria-label", closeLabel);
        setTooltip(closeBtn, closeLabel);
        setIconElement(closeBtn, "x");
        closeBtn.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.close();
        };

        const list = root.createDiv("dida-overflow-popover-list");
        list.setAttribute("role", "list");
        this.tasks.forEach((task) => this.renderRow(list, task));
    }

    private renderRow(list: HTMLElement, task: DidaTask): void {
        const completed = task.status === 2;
        const row = list.createDiv("dida-overflow-task-row");
        row.setAttribute("role", "listitem");

        const checkbox = createTaskCheckbox(task, {
            cls: "dida-overflow-task-checkbox",
            ariaLabel: this.host.t(completed ? "taskView.restoreIncomplete" : "taskView.completeTask"),
            onChange: () => {
                this.host.onToggleTask(task);
            }
        });
        checkbox.addEventListener("click", (event) => event.stopPropagation());
        row.appendChild(checkbox);

        const presentation = this.host.getTaskPresentation(task);
        const openBtn = row.createEl("button", { cls: "dida-overflow-task-open" });
        openBtn.type = "button";

        const colorEl = openBtn.createSpan({ cls: "dida-overflow-task-color" });
        colorEl.setCssStyles({ backgroundColor: presentation.color });

        const content = openBtn.createSpan({ cls: "dida-overflow-task-content" });
        renderTaskTitleElement(content, task, {
            completedClass: "dida-overflow-task-title is-completed",
            titleClass: "dida-overflow-task-title",
            fallbackTitle: this.host.t("common.untitledTask")
        });
        if (presentation.timeLabel || presentation.parentLabel) {
            const meta = content.createSpan({ cls: "dida-overflow-task-meta" });
            if (presentation.timeLabel) {
                meta.createSpan({ cls: "dida-overflow-task-time", text: presentation.timeLabel });
            }
            if (presentation.parentLabel) {
                meta.createSpan({ cls: "dida-overflow-task-parent", text: `↳ ${presentation.parentLabel}` });
            }
        }

        openBtn.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.host.onOpenTask(task);
        };
        row.onclick = (event) => {
            const target = event.target as Element | null;
            if (target && typeof target.closest === "function" && target.closest("input, button")) return;
            event.preventDefault();
            event.stopPropagation();
            this.host.onOpenTask(task);
        };
        row.oncontextmenu = (event) => {
            const target = event.target as Element | null;
            if (target && typeof target.closest === "function" && target.closest("input, textarea")) return;
            event.preventDefault();
            event.stopPropagation();
            this.host.onTaskContextMenu?.(task, event);
        };
    }

    private placeNearAnchor(root: HTMLElement): void {
        const win = root.ownerDocument.defaultView || window;
        const vp = getVisibleViewport(root.ownerDocument, win);
        const margin = 8;
        const gap = 6;
        const anchorRect = this.anchor.getBoundingClientRect();
        root.style.maxHeight = `${Math.max(120, vp.height - margin * 2)}px`;
        const rect = root.getBoundingClientRect();
        const maxLeft = Math.max(vp.left + margin, vp.right - margin - rect.width);
        const left = Math.min(Math.max(vp.left + margin, anchorRect.left), maxLeft);
        let top = anchorRect.bottom + gap;
        if (top + rect.height > vp.bottom - margin) {
            const above = Math.min(anchorRect.top, vp.bottom - margin) - gap - rect.height;
            top = above >= vp.top + margin ? above : Math.max(vp.top + margin, vp.bottom - margin - rect.height);
        }
        top = Math.min(Math.max(vp.top + margin, top), Math.max(vp.top + margin, vp.bottom - margin - rect.height));
        root.style.left = `${Math.round(left)}px`;
        root.style.top = `${Math.round(top)}px`;
    }

    protected getKeyboardItems(scope: HTMLElement | null): HTMLElement[] {
        return Array.from(scope?.querySelectorAll<HTMLElement>(".dida-overflow-task-open") || []);
    }

    protected getActiveKeyboardIndex(items: HTMLElement[]): number {
        const active = (this.rootEl?.ownerDocument || document).activeElement as HTMLElement | null;
        return active ? items.indexOf(active) : -1;
    }

    protected getCurrentKeyboardItem(): HTMLElement | null {
        const active = (this.rootEl?.ownerDocument || document).activeElement as HTMLElement | null;
        if (!active || typeof active.closest !== "function") return null;
        const item = active.closest<HTMLElement>(".dida-overflow-task-open");
        return item && this.rootEl?.contains(item) ? item : null;
    }
}
