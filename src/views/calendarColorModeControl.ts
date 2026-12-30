import type DidaFocusPlugin from "../main";
import type { DidaTask } from "../types";
import type { MessageKey, MessageParams } from "../i18n";
import { LAYER_Z, LayerHandle, layerManagerFor } from "../layerManager";
import { getVisibleViewport } from "../viewport";
import { setIconElement } from "../utils";
import {
    CalendarColorMode,
    CalendarTaskPaint,
    getCalendarPriorityPaint,
    getCalendarProjectPaint,
    getCalendarTagPaint,
    getCalendarTaskPaint,
    normalizeCalendarColorMode
} from "../calendarColor";

/** 日历 / 项目时间线共用的任务块配色（按重要度 / 清单 / 标签）。 */
export function getCalendarTaskPaintForTask(plugin: DidaFocusPlugin, task: any): CalendarTaskPaint {
    const mode = normalizeCalendarColorMode(plugin.settings.calendarColorMode);
    return getCalendarTaskPaint(task, mode, {
        catalog: plugin.settings.tagCatalog || [],
        getProjectColor: (item) => {
            try {
                const info = plugin.resolveTaskProjectInfo(item as DidaTask);
                return plugin.getProjectColor(info?.id, info?.name);
            } catch (e) {
                return null;
            }
        }
    });
}

function getColorModeMessageKey(mode: CalendarColorMode): MessageKey {
    if (mode === "priority") return "taskView.calendarColorMode.priority";
    if (mode === "tag") return "taskView.calendarColorMode.tag";
    return "taskView.calendarColorMode.project";
}

function getColorModeDescKey(mode: CalendarColorMode): MessageKey {
    if (mode === "priority") return "taskView.calendarColorMode.priorityDesc";
    if (mode === "tag") return "taskView.calendarColorMode.tagDesc";
    return "taskView.calendarColorMode.projectDesc";
}

/**
 * 「显示方式」工具栏按钮 + 仿官方浮层。
 * 日历时间段视图与项目时间线共用同一套入口、浮层定位、图例和配色设置。
 */
export class CalendarColorModeControl {
    private panel: HTMLElement | null = null;
    private anchor: HTMLElement | null = null;
    private layer: LayerHandle | null = null;
    private button: HTMLButtonElement | null = null;
    private buttonLabelEl: HTMLElement | null = null;

    constructor(
        private plugin: DidaFocusPlugin,
        private onChange: () => void,
        private t: (key: MessageKey, params?: MessageParams) => string
    ) { }

    getMode(): CalendarColorMode {
        return normalizeCalendarColorMode(this.plugin.settings.calendarColorMode);
    }

    createButton(parent: HTMLElement): HTMLButtonElement {
        const button = parent.createEl("button", {
            cls: "dida-calendar-color-mode-btn",
            attr: { type: "button", "aria-haspopup": "dialog" }
        });
        this.button = button;
        const label = button.createSpan();
        this.buttonLabelEl = label;
        const chevron = button.createSpan({ cls: "dida-calendar-color-mode-chevron" });
        setIconElement(chevron, "chevron-down");
        this.syncButton();
        button.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            this.toggle(button);
        };
        // 工具栏重建时保持面板打开：只换锚点并原位刷新内容与位置
        if (this.panel) {
            this.anchor = button;
            this.renderPanelContent(this.panel);
            this.positionPanel(this.panel, button);
            this.layer?.refresh();
        }
        return button;
    }

    private syncButton(): void {
        if (!this.button || !this.buttonLabelEl) return;
        const key = getColorModeMessageKey(this.getMode());
        const label = this.t(key);
        this.buttonLabelEl.textContent = label;
        this.button.setAttribute("aria-label", `${this.t("taskView.calendarColorMode.label")}: ${label}`);
    }

    close(): void {
        const layer = this.layer;
        const panel = this.panel;
        this.layer = null;
        this.panel = null;
        this.anchor = null;
        if (layer) layer.dispose();
        if (panel) panel.remove();
    }

    private positionPanel(panel: HTMLElement, anchor: HTMLElement): void {
        const win = panel.ownerDocument?.defaultView || window;
        const vp = getVisibleViewport(panel.ownerDocument, win);
        const margin = 8;
        const gap = 6;
        const anchorRect = anchor.getBoundingClientRect();
        panel.style.maxHeight = `${Math.max(120, vp.height - margin * 2)}px`;
        const panelRect = panel.getBoundingClientRect();
        const maxLeft = Math.max(vp.left + margin, vp.right - panelRect.width - margin);
        let left = anchorRect.right - panelRect.width;
        left = Math.min(Math.max(left, vp.left + margin), maxLeft);
        let top = anchorRect.bottom + gap;
        if (top + panelRect.height > vp.bottom - margin) {
            const above = Math.min(anchorRect.top, vp.bottom - margin) - panelRect.height - gap;
            top = above >= vp.top + margin ? above : Math.max(vp.top + margin, vp.bottom - panelRect.height - margin);
        }
        top = Math.min(Math.max(vp.top + margin, top), Math.max(vp.top + margin, vp.bottom - panelRect.height - margin));
        panel.style.left = `${Math.round(left)}px`;
        panel.style.top = `${Math.round(top)}px`;
    }

    private toggle(anchor: HTMLElement): void {
        if (this.panel && this.anchor === anchor) {
            this.close();
            return;
        }
        this.close();
        const doc = anchor.ownerDocument || document;
        const panel = doc.body.createDiv("dida-calendar-color-panel");
        panel.setAttribute("role", "dialog");
        this.renderPanelContent(panel);
        this.panel = panel;
        this.anchor = anchor;
        this.positionPanel(panel, anchor);
        this.layer = layerManagerFor(doc).open({
            kind: "menu",
            name: "calendar-color-panel",
            zIndex: LAYER_Z.menu,
            elements: () => [this.panel],
            anchors: () => [this.anchor],
            outsidePointer: "dismiss",
            escape: "dismiss",
            escapePreventDefault: true,
            scroll: "ignore",
            resize: () => {
                if (this.panel && this.anchor) this.positionPanel(this.panel, this.anchor);
            },
            closeOnWindowBlur: true,
            closeOnVisibilityHidden: true,
            onDismiss: () => this.close()
        });
    }

    private renderPanelContent(panel: HTMLElement): void {
        panel.empty();
        const currentMode = this.getMode();
        const header = panel.createDiv("dida-calendar-color-panel-header");
        header.createSpan({
            cls: "dida-calendar-color-panel-title",
            text: this.t("taskView.calendarColorMode.label")
        });
        const selectWrap = header.createDiv("dida-calendar-color-select");
        const trigger = selectWrap.createEl("button", {
            cls: "dida-calendar-color-select-trigger",
            attr: { type: "button", "aria-haspopup": "listbox", "aria-expanded": "false" }
        });
        trigger.createSpan({ text: this.t(getColorModeMessageKey(currentMode)) });
        const triggerChevron = trigger.createSpan({ cls: "dida-calendar-color-select-chevron" });
        setIconElement(triggerChevron, "chevron-down");

        const options = selectWrap.createDiv("dida-calendar-color-options");
        options.setAttribute("role", "listbox");
        (["priority", "project", "tag"] as CalendarColorMode[]).forEach((mode) => {
            const option = options.createEl("button", {
                cls: "dida-calendar-color-option",
                attr: {
                    type: "button",
                    role: "option",
                    "aria-selected": String(mode === currentMode)
                }
            });
            if (mode === currentMode) option.addClass("is-selected");
            option.createSpan({ text: this.t(getColorModeMessageKey(mode)) });
            if (mode === currentMode) {
                const check = option.createSpan({ cls: "dida-calendar-color-option-check" });
                setIconElement(check, "check");
            }
            option.onclick = (event) => {
                event.preventDefault();
                event.stopPropagation();
                if (mode === this.getMode()) {
                    options.removeClass("is-open");
                    trigger.setAttribute("aria-expanded", "false");
                    return;
                }
                this.plugin.settings.calendarColorMode = mode;
                this.syncButton();
                this.onChange();
                if (this.panel) {
                    this.renderPanelContent(this.panel);
                    if (this.anchor) this.positionPanel(this.panel, this.anchor);
                    this.layer?.refresh();
                }
                void this.plugin.saveSettings();
            };
        });
        trigger.onclick = (event) => {
            event.preventDefault();
            event.stopPropagation();
            const open = !options.hasClass("is-open");
            options.toggleClass("is-open", open);
            trigger.setAttribute("aria-expanded", String(open));
        };

        panel.createDiv({
            cls: "dida-calendar-color-panel-desc",
            text: this.t(getColorModeDescKey(currentMode))
        });

        const legend = panel.createDiv("dida-calendar-color-legend");
        if (currentMode === "priority") {
            this.renderPriorityLegend(legend);
        } else if (currentMode === "tag") {
            this.renderTagLegend(legend);
        } else {
            this.renderProjectLegend(legend);
        }
    }

    private appendLegendRow(container: HTMLElement, iconName: string, label: string, paint: { background: string; swatch: string | null }): void {
        const row = container.createDiv("dida-calendar-color-legend-row");
        const icon = row.createSpan({ cls: "dida-calendar-color-legend-icon" });
        setIconElement(icon, iconName);
        row.createSpan({ cls: "dida-calendar-color-legend-name", text: label });
        if (paint.swatch) {
            const dot = row.createSpan({ cls: "dida-calendar-color-legend-dot" });
            dot.style.backgroundColor = paint.swatch;
        }
    }

    private renderPriorityLegend(legend: HTMLElement): void {
        const entries: { priority: number; labelKey: MessageKey }[] = [
            { priority: 5, labelKey: "taskView.priorityMenuHigh" },
            { priority: 3, labelKey: "taskView.priorityMenuMedium" },
            { priority: 1, labelKey: "taskView.priorityMenuLow" },
            { priority: 0, labelKey: "taskView.priorityNone" }
        ];
        entries.forEach((entry) => {
            this.appendLegendRow(legend, "flag", this.t(entry.labelKey), getCalendarPriorityPaint(entry.priority));
        });
    }

    private renderProjectLegend(legend: HTMLElement): void {
        const projects = this.plugin.getAvailableProjectConfigs().filter((project) =>
            !!project
            && !!project.name
            && (this.plugin.settings.showArchivedProjects || !project.isArchived)
            && this.plugin.isProjectVisible(project.id, project.name)
        );
        projects.forEach((project) => {
            const color = this.plugin.getProjectColor(project.id, project.name);
            this.appendLegendRow(
                legend,
                this.plugin.getProjectIconName(project.id, project.name),
                this.plugin.getProjectDisplayName(project.name),
                getCalendarProjectPaint(color)
            );
        });
    }

    private renderTagLegend(legend: HTMLElement): void {
        const catalog = this.plugin.settings.tagCatalog || [];
        this.appendLegendRow(
            legend,
            "tag",
            this.t("taskView.calendarColorMode.noTag"),
            getCalendarTagPaint("", catalog)
        );

        const seen = new Set<string>();
        const entries: { tag: string; label: string }[] = [];
        const addTag = (rawTag: unknown, rawLabel?: unknown) => {
            const tag = typeof rawTag === "string" ? rawTag.trim() : "";
            if (!tag) return;
            const key = tag.toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);
            const label = typeof rawLabel === "string" && rawLabel.trim() ? rawLabel.trim() : tag;
            entries.push({ tag: key, label });
        };
        catalog.forEach((entry) => addTag(entry?.name, entry?.label || entry?.name));

        const extraTags = new Map<string, string>();
        [...(this.plugin.settings.tasks || []), ...(this.plugin.settings.completedTasks || [])].forEach((task) => {
            (task?.tags || []).forEach((rawTag) => {
                const tag = typeof rawTag === "string" ? rawTag.trim() : "";
                if (!tag) return;
                const key = tag.toLowerCase();
                if (seen.has(key) || extraTags.has(key)) return;
                extraTags.set(key, tag);
            });
        });
        Array.from(extraTags.entries())
            .sort((a, b) => a[1].localeCompare(b[1]))
            .forEach(([key, label]) => addTag(key, label));

        entries.forEach((entry) => {
            this.appendLegendRow(legend, "tag", entry.label, getCalendarTagPaint(entry.tag, catalog));
        });
    }
}
