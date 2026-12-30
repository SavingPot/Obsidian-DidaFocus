import { App, Notice } from "obsidian";
import type DidaFocusPlugin from "../main";
import { formatMonthDay, MessageKey, MessageParams } from "../i18n";
import { TaskScheduleInput } from "../types";
import { formatRelativeDayLabel } from "../relativeDate";
import { DatePickerModal } from "./DatePickerModal";
import { TaskComposerMenu } from "../views/TaskComposerMenu";
import { TaskTagMenu, collectExistingTags } from "../views/TaskTagMenu";
import { setIconElement, setTextWithIcon } from "../utils";
import { LAYER_Z, LayerHandle, layerManagerFor } from "../layerManager";
import { TaskScheduleValue } from "../taskSchedule";

export interface TaskCreateProject {
    id: string;
    name: string;
}

export interface TaskComposerExtras {
    priority: number;
    tags: string[];
}

function normalizeComposerScheduleDate(value: unknown): string | null {
    if (!value) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    if (typeof value === "string") return value;
    return null;
}

let lastPointerPosition: { x: number; y: number; at: number } | null = null;
let pointerTrackerInstalled = false;
function trackPointerPosition(): void {
    if (pointerTrackerInstalled || typeof document === "undefined") return;
    pointerTrackerInstalled = true;
    document.addEventListener("pointerdown", (event) => {
        lastPointerPosition = { x: event.clientX, y: event.clientY, at: Date.now() };
    }, true);
}

export interface TaskComposerModalOptions {
    app: App;
    plugin: DidaFocusPlugin;
    projects: TaskCreateProject[];
    defaultProjectId?: string;
    defaultDate?: Date | null;
    /** 预选排期（优先于 defaultDate）；显式传 null 表示以未设置日期打开。 */
    defaultSchedule?: TaskScheduleInput | null;
    triggerElement?: HTMLElement | null;
    scopeElement?: HTMLElement | null;
    heading?: string;
    onSubmit: (
        title: string,
        project: TaskCreateProject,
        schedule: TaskScheduleInput | null,
        extras: TaskComposerExtras
    ) => void | Promise<void>;
    onClose?: () => void;
}

/**
 * 独立的「详细」新建任务界面：与任务列表顶部详细输入框同款布局与操作，
 * 固定在黑色遮罩上展示，不受 taskComposerStyleDesktop/Mobile 设置影响。
 */
export class TaskComposerModal {
    private overlay: HTMLElement | null = null;
    private panel: HTMLElement | null = null;
    private layer: LayerHandle | null = null;
    private composerMenu: TaskComposerMenu | null = null;
    private tagMenu: TaskTagMenu | null = null;
    private closed = false;
    private anchorPoint: { x: number; y: number } | null = null;

    constructor(private options: TaskComposerModalOptions) { }

    private t(key: MessageKey, params?: MessageParams): string {
        return this.options.plugin.t(key, params);
    }

    private getInitialSchedule(): TaskScheduleInput | null {
        if (this.options.defaultSchedule !== undefined) {
            const input = this.options.defaultSchedule;
            if (!input) return null;
            return {
                startDate: normalizeComposerScheduleDate(input.startDate),
                dueDate: normalizeComposerScheduleDate(input.dueDate),
                isAllDay: input.isAllDay !== false,
                repeatFlag: input.repeatFlag || null,
                ...(input.reminders !== undefined ? { reminders: input.reminders } : {})
            };
        }
        const defaultDate = this.options.defaultDate;
        if (defaultDate === null) return null;
        const date = defaultDate instanceof Date ? defaultDate : new Date();
        const due = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
        return { startDate: null, dueDate: due.toISOString(), isAllDay: true, repeatFlag: null };
    }

    private getScheduleLabel(schedule: TaskScheduleInput | null): string {
        const startValue = schedule?.startDate || schedule?.dueDate || null;
        const start = startValue ? new Date(startValue) : null;
        if (!start || Number.isNaN(start.getTime())) return this.t("taskView.noDateSet");
        const dueValue = schedule?.dueDate ? new Date(schedule.dueDate) : null;
        if (dueValue && !Number.isNaN(dueValue.getTime()) && dueValue.toDateString() !== start.toDateString()) {
            return `${formatMonthDay(start, this.options.plugin.getUiLanguage())}–${formatMonthDay(dueValue, this.options.plugin.getUiLanguage())}`;
        }
        const dateLabel = formatRelativeDayLabel(start, {
            language: this.options.plugin.getUiLanguage(),
            translate: (key, params) => this.t(key, params),
            style: this.options.plugin.settings.relativeDateStyle === "days" ? "days" : "weekday"
        });
        if (schedule?.isAllDay) return dateLabel;
        return `${dateLabel} ${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`;
    }

    private isScheduleOverdue(schedule: TaskScheduleInput | null): boolean {
        const value = schedule?.dueDate || schedule?.startDate || null;
        const start = value ? new Date(value) : null;
        if (!start || Number.isNaN(start.getTime())) return false;
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        start.setHours(0, 0, 0, 0);
        return start.getTime() < today.getTime();
    }

    private positionPanel(): void {
        const panel = this.panel;
        const overlay = this.overlay;
        if (!panel || !overlay) return;
        const doc = overlay.ownerDocument || document;
        const win = doc.defaultView || window;
        const viewportWidth = win.innerWidth || 1024;
        const viewportHeight = win.innerHeight || 768;
        const rect = panel.getBoundingClientRect();
        const width = rect.width || Math.min(440, viewportWidth - 16);
        const height = rect.height || 120;
        const anchor = this.anchorPoint || { x: Math.max(8, (viewportWidth - width) / 2), y: Math.max(8, viewportHeight * 0.25) };
        let left = anchor.x + 8;
        let top = anchor.y + 8;
        if (left + width > viewportWidth - 8) left = anchor.x - width - 8;
        if (top + height > viewportHeight - 8) top = anchor.y - height - 8;
        left = Math.max(8, Math.min(left, viewportWidth - width - 8));
        top = Math.max(8, Math.min(top, viewportHeight - height - 8));
        panel.style.left = `${Math.round(left)}px`;
        panel.style.top = `${Math.round(top)}px`;
    }

    open(): void {
        if (this.overlay) return;
        this.closed = false;
        trackPointerPosition();
        const plugin = this.options.plugin;
        const doc = this.options.triggerElement?.ownerDocument || this.options.scopeElement?.ownerDocument || document;
        const recentPointer = lastPointerPosition && Date.now() - lastPointerPosition.at <= 5000 ? lastPointerPosition : null;
        if (recentPointer) {
            this.anchorPoint = { x: recentPointer.x, y: recentPointer.y };
        } else if (this.options.triggerElement?.isConnected) {
            const rect = this.options.triggerElement.getBoundingClientRect();
            this.anchorPoint = { x: rect.left || rect.right || 24, y: rect.top || rect.bottom || 24 };
        } else {
            this.anchorPoint = null;
        }
        const overlay = doc.body.createDiv("dida-task-composer-overlay");
        this.overlay = overlay;
        const panel = overlay.createDiv("dida-task-composer-dialog");
        this.panel = panel;
        if (this.options.heading) {
            panel.createDiv({ cls: "dida-task-composer-heading", text: this.options.heading });
        }

        const projects = this.options.projects.length > 0
            ? this.options.projects.slice()
            : [{ id: "inbox", name: plugin.getProjectDisplayName("inbox") }];
        let selectedProjectId = this.options.defaultProjectId || projects[0].id;
        if (!projects.some((project) => project.id === selectedProjectId)) selectedProjectId = projects[0].id;
        let schedule = this.getInitialSchedule();
        let priority = 0;
        let tags: string[] = [];

        const filterBar = panel.createDiv("dida-task-filter-bar is-task-composer-open");
        const searchContainer = filterBar.createDiv("dida-task-list-search");
        const inputWrap = searchContainer.createDiv("dida-search-input-wrap is-composer-expanded");
        const input = inputWrap.createEl("input", {
            type: "text",
            cls: "dida-search-input",
            attr: { placeholder: this.t("taskView.composerPlaceholder") }
        });
        const leading = inputWrap.createSpan({ cls: "dida-task-composer-leading" });
        leading.setAttribute("aria-hidden", "true");
        setIconElement(leading, "plus");
        inputWrap.insertBefore(leading, input);
        const clearBtn = inputWrap.createEl("button", { cls: "dida-search-clear-btn", attr: { type: "button" } });
        clearBtn.setAttribute("aria-label", this.t("taskView.clearComposerInput"));
        setIconElement(clearBtn, "x");
        const updateClear = () => {
            clearBtn.style.display = input.value.length > 0 ? "flex" : "none";
        };
        updateClear();
        input.addEventListener("input", updateClear);
        clearBtn.addEventListener("click", () => {
            input.value = "";
            updateClear();
            input.focus();
        });

        const actions = inputWrap.createDiv("dida-task-composer-actions");

        const dateBtn = actions.createEl("button", { cls: "dida-task-composer-date", attr: { type: "button" } });
        const updateDateButton = () => {
            dateBtn.empty();
            setTextWithIcon(dateBtn, this.getScheduleLabel(schedule), "calendar-days");
            dateBtn.setAttribute("aria-label", this.t("taskView.setDateAndTime"));
            dateBtn.toggleClass("is-overdue", this.isScheduleOverdue(schedule));
        };
        updateDateButton();
        dateBtn.onclick = () => {
            const initialSchedule = schedule ? {
                startDate: schedule.startDate || null,
                dueDate: schedule.dueDate || null,
                isAllDay: schedule.isAllDay,
                repeatFlag: schedule.repeatFlag || null
            } : null;
            new DatePickerModal(
                this.options.app,
                schedule?.startDate || schedule?.dueDate || null,
                async (value: TaskScheduleValue) => {
                    schedule = {
                        startDate: value.startDate ? value.startDate.toISOString() : null,
                        dueDate: value.dueDate ? value.dueDate.toISOString() : null,
                        isAllDay: value.isAllDay,
                        repeatFlag: value.repeatFlag || null,
                        reminders: value.reminders
                    };
                    updateDateButton();
                },
                dateBtn,
                plugin,
                null,
                {
                    initialSchedule,
                    popupClass: "dida-sidebar-date-popup",
                    withOverlay: false
                }
            ).open();
        };

        const priorityBtn = actions.createEl("button", { cls: "dida-task-composer-priority", attr: { type: "button" } });
        const getPriorityLabel = () => {
            if (priority === 5) return this.t("taskContextMenu.priorityHigh");
            if (priority === 3) return this.t("taskContextMenu.priorityMedium");
            if (priority === 1) return this.t("taskContextMenu.priorityLow");
            return this.t("taskContextMenu.priorityNone");
        };
        const updatePriorityButton = () => {
            priorityBtn.empty();
            setIconElement(priorityBtn, "flag");
            priorityBtn.removeClass("is-priority-high", "is-priority-medium", "is-priority-low", "is-priority-none");
            priorityBtn.addClass(priority === 5 ? "is-priority-high" : priority === 3 ? "is-priority-medium" : priority === 1 ? "is-priority-low" : "is-priority-none");
            priorityBtn.setAttribute("aria-label", `${this.t("taskContextMenu.priority")}: ${getPriorityLabel()}`);
        };
        updatePriorityButton();

        const projectBtn = actions.createEl("button", { cls: "dida-task-composer-project", attr: { type: "button" } });
        setIconElement(projectBtn, "folder");
        const updateProjectButton = () => {
            const project = projects.find((item) => item.id === selectedProjectId) || projects[0];
            projectBtn.setAttribute("aria-label", this.t("taskView.addToProjectLabel", {
                name: plugin.getProjectDisplayName(project?.name || "")
            }));
        };
        updateProjectButton();

        const tagsBtn = actions.createEl("button", { cls: "dida-task-composer-tags", attr: { type: "button" } });
        const updateTagsButton = () => {
            tagsBtn.empty();
            setIconElement(tagsBtn, "tag");
            tagsBtn.toggleClass("is-active", tags.length > 0);
            tagsBtn.setAttribute("aria-label", tags.length
                ? `${this.t("taskContextMenu.tags")}: ${tags.join(", ")}`
                : this.t("taskContextMenu.tags"));
        };
        updateTagsButton();

        const closeComposerMenu = () => {
            const menu = this.composerMenu;
            this.composerMenu = null;
            menu?.close();
        };
        const openComposerMenu = (
            anchor: HTMLElement,
            sections: { priority?: boolean; project?: boolean; tags?: boolean },
            inlineProject = false
        ) => {
            if (this.composerMenu) {
                closeComposerMenu();
                return;
            }
            const menu = new TaskComposerMenu({
                plugin,
                anchor,
                projects,
                sections,
                inlineProject,
                getPriority: () => priority,
                onPriorityChange: (value) => {
                    priority = value;
                    updatePriorityButton();
                },
                getProjectId: () => selectedProjectId,
                onProjectChange: (projectId) => {
                    selectedProjectId = projectId;
                    updateProjectButton();
                },
                getTags: () => tags,
                onTagsChange: (next) => { tags = next.slice(); },
                onClose: () => {
                    if (this.composerMenu === menu) this.composerMenu = null;
                }
            });
            this.composerMenu = menu;
            menu.open();
        };
        priorityBtn.onclick = () => {
            openComposerMenu(priorityBtn, { priority: true, project: false, tags: false });
        };
        projectBtn.onclick = () => {
            openComposerMenu(projectBtn, { priority: false, project: true, tags: false }, true);
        };
        tagsBtn.onclick = () => {
            if (this.tagMenu) {
                const menu = this.tagMenu;
                this.tagMenu = null;
                menu.close();
                return;
            }
            closeComposerMenu();
            const menu = new TaskTagMenu({
                plugin,
                anchorRect: tagsBtn.getBoundingClientRect(),
                align: "right",
                anchorEl: tagsBtn,
                centerOnPhone: false,
                initialTags: tags,
                existingTags: collectExistingTags(plugin),
                onChange: (next) => {
                    tags = next.slice();
                    updateTagsButton();
                },
                onClose: () => {
                    if (this.tagMenu === menu) this.tagMenu = null;
                }
            });
            this.tagMenu = menu;
            menu.open();
        };

        const submitBtn = actions.createEl("button", {
            text: this.t("modal.addTask.primary"),
            cls: "dida-task-composer-submit mod-cta",
            attr: { type: "button" }
        });
        let submitting = false;
        const submit = () => {
            const title = input.value.trim();
            if (!title) {
                new Notice(this.t("modal.addTask.titleEmpty"));
                input.focus();
                return;
            }
            if (submitting) return;
            const project = projects.find((item) => item.id === selectedProjectId) || projects[0];
            if (!project) {
                new Notice(this.t("modal.addTask.noProjects"));
                return;
            }
            submitting = true;
            submitBtn.disabled = true;
            const result = this.options.onSubmit(title, project, schedule, { priority, tags: tags.slice() });
            this.close();
            if (result && typeof (result as Promise<void>).catch === "function") {
                (result as Promise<void>).catch((error: any) => {
                    new Notice(error?.message || this.t("taskView.addTaskFailed"));
                });
            }
        };
        submitBtn.onclick = () => submit();
        input.addEventListener("keydown", (event) => {
            if (event.key === "Escape") {
                event.preventDefault();
                this.close();
            } else if (event.key === "Enter" && !event.isComposing) {
                event.preventDefault();
                submit();
            }
        });

        overlay.addEventListener("click", (event) => {
            if (event.target === overlay) {
                event.preventDefault();
                event.stopPropagation();
                this.close();
            }
        });
        overlay.addEventListener("touchstart", (event) => {
            if (event.target === overlay) {
                event.preventDefault();
                this.close();
            }
        }, { passive: false });

        this.positionPanel();
        this.layer = layerManagerFor(doc).open({
            kind: "composer",
            name: "task-composer",
            zIndex: LAYER_Z.composer,
            elements: () => [overlay],
            outsidePointer: "dismiss",
            escape: "dismiss",
            resize: () => this.positionPanel(),
            onDismiss: () => this.close()
        });
        window.setTimeout(() => {
            if (!this.overlay) return;
            this.positionPanel();
            input.focus();
        }, 30);
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        const menu = this.composerMenu;
        this.composerMenu = null;
        menu?.close();
        const tagMenu = this.tagMenu;
        this.tagMenu = null;
        tagMenu?.close();
        this.layer?.dispose();
        this.layer = null;
        this.overlay?.remove();
        this.overlay = null;
        this.panel = null;
        this.options.onClose?.();
    }
}
