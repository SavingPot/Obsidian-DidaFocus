import { Modal, Notice, Platform } from "obsidian";
import type DidaFocusPlugin from "../main";
import type { TaskScheduleValue } from "../taskSchedule";
import type { DidaTask } from "../types";
import { setIconElement, showToggleMenu } from "../utils";
import { addTaskPriorityMenuItems } from "../views/priorityMenu";
import { ProjectPickerMenu } from "../views/ProjectPickerMenu";
import {
    applyDetailPriorityButtonState,
    createDetailField,
    renderTaskDetailDateChip
} from "../views/taskDetailFields";
import { DatePickerModal } from "./DatePickerModal";

/**
 * 点击 Markdown 中的 Dida 任务链接时弹出的紧凑编辑窗。
 * 字段渲染与日期/优先级状态复用详情面板（`taskDetailFields`），保存复用插件宿主逻辑。
 */
export class LinkedTaskModal extends Modal {
    private resize?: ResizeObserver;
    private picker?: DatePickerModal;
    private projectPicker?: ProjectPickerMenu;
    private resizeListener?: () => void;

    constructor(private plugin: DidaFocusPlugin, private task: DidaTask, private anchor?: DOMRect) {
        super(plugin.app);
    }

    private positionAnchored(modal: HTMLElement): void {
        const anchor = this.anchor;
        if (!anchor) return;
        const win = modal.ownerDocument?.defaultView || window;
        const width = win.innerWidth || 1024;
        const height = win.innerHeight || 768;
        const rect = modal.getBoundingClientRect();
        const modalWidth = rect.width || modal.offsetWidth || 368;
        const modalHeight = rect.height || modal.offsetHeight || 220;
        const below = anchor.bottom + 8;
        const y = below + modalHeight < height - 10 ? below : anchor.top - modalHeight - 8;
        modal.style.left = `${Math.max(10, Math.min(anchor.left - 16, width - modalWidth - 10))}px`;
        modal.style.top = `${Math.max(10, Math.min(y, Math.max(10, height - modalHeight - 10)))}px`;
    }

    onOpen() {
        const { plugin, task, contentEl } = this;
        this.modalEl.addClass("dida-linked-task");
        this.modalEl.setAttribute("aria-label", plugin.t("linkedTask.edit"));
        this.containerEl.addClass("dida-linked-container");

        const title = createDetailField(contentEl.createDiv("dida-task-detail-header"), task.title || "",
            plugin.t("taskView.detailTitlePlaceholder"), true);
        const body: "desc" | "content" = task.kind === "CHECKLIST" ? "desc" : "content";
        const originalDescription = task[body] || "";
        const description = createDetailField(contentEl.createDiv("dida-task-detail-content"), originalDescription,
            plugin.t("linkedTask.description"), false, { minHeight: 64 });

        const fields = contentEl.createDiv("dida-task-detail-footer");
        const project = fields.createEl("button", { cls: "dida-task-detail-project dida-clickable-project" });
        project.setAttribute("aria-label", plugin.t("taskView.switchProject"));
        setIconElement(project.createSpan(), "folder");
        const projectNameEl = project.createSpan();

        const priority = fields.createEl("button", { cls: "dida-task-detail-priority-btn" });
        setIconElement(priority, "flag");

        const date = fields.createEl("button", { cls: "dida-task-detail-date dida-clickable-date" });
        date.setAttribute("aria-label", plugin.t("taskView.setDate"));

        let scheduleValue: TaskScheduleValue | null = null;
        let scheduleChanged = false;
        const renderDate = () => {
            renderTaskDetailDateChip(plugin, date, scheduleValue || task, task.status);
        };
        renderDate();
        date.onclick = () => {
            const liveIndex = plugin.settings.tasks.findIndex((item) => item.didaId && item.didaId === task.didaId);
            const initial = scheduleValue || task;
            this.picker = new DatePickerModal(
                this.app,
                task.startDate || task.dueDate || null,
                (value) => {
                    scheduleValue = value;
                    scheduleChanged = true;
                    renderDate();
                },
                date,
                plugin,
                liveIndex !== -1 ? liveIndex : null,
                {
                    initialSchedule: {
                        startDate: initial.startDate || null,
                        dueDate: initial.dueDate || null,
                        isAllDay: initial.isAllDay,
                        repeatFlag: initial.repeatFlag || null
                    },
                    popupClass: "dida-sidebar-date-popup"
                }
            );
            this.picker.open();
        };

        let rank = task.priority || 0;
        const renderPriority = () => applyDetailPriorityButtonState(plugin, priority, rank);
        renderPriority();
        priority.onclick = () => {
            showToggleMenu(priority, (menu) => {
                addTaskPriorityMenuItems(menu, plugin, rank, (value) => {
                    rank = value;
                    renderPriority();
                });
            });
        };

        const originalProjectId = task.projectId || "inbox";
        const projectEntries = plugin.getAvailableProjectConfigs()
            .filter((entry) => !entry.isArchived && !entry.isLocalOnly && !!entry.id)
            .map((entry) => ({ id: entry.id || "inbox", name: entry.name }));
        if (!projectEntries.some((entry) => entry.id === originalProjectId)) {
            projectEntries.unshift({
                id: originalProjectId,
                name: task.projectName || plugin.getProjectDisplayInfo(originalProjectId).name
            });
        }
        let selectedProjectId = originalProjectId;
        const renderProject = () => {
            const entry = projectEntries.find((item) => item.id === selectedProjectId);
            projectNameEl.setText(plugin.getProjectDisplayName(entry?.name || plugin.getProjectDisplayInfo(selectedProjectId).name));
        };
        renderProject();
        project.onclick = () => {
            if (this.projectPicker) {
                this.projectPicker.close();
                this.projectPicker = null;
                return;
            }
            const menu = new ProjectPickerMenu({
                plugin,
                anchor: project,
                projects: projectEntries,
                currentProjectId: selectedProjectId,
                onSelect: (entry) => {
                    selectedProjectId = entry.id || "inbox";
                    renderProject();
                },
                onClose: () => {
                    if (this.projectPicker === menu) this.projectPicker = null;
                }
            });
            this.projectPicker = menu;
            menu.open();
        };

        const save = fields.createEl("button", { cls: "mod-cta", text: plugin.t("common.save") });
        const modal = this.modalEl;
        const anchor = this.anchor;
        if (anchor) {
            modal.addClass("is-anchored");
            const position = () => this.positionAnchored(modal);
            position();
            if (typeof ResizeObserver !== "undefined") {
                this.resize = new ResizeObserver(position);
                this.resize.observe(modal);
            }
            if (typeof window !== "undefined") {
                this.resizeListener = position;
                window.addEventListener("resize", position);
            }
            window.requestAnimationFrame(position);
        }

        save.onclick = async () => {
            if (!title.value.trim()) {
                title.focus();
                new Notice(plugin.t("notice.taskTitleEmpty"));
                return;
            }
            save.disabled = true;
            try {
                const patch: Partial<DidaTask> = {};
                if (title.value.trim() !== (task.title || "")) patch.title = title.value.trim();
                if (rank !== (task.priority || 0)) patch.priority = rank;
                if (description.value !== originalDescription) {
                    patch[body] = description.value;
                    if (task.items?.length) {
                        patch.content = description.value;
                        patch.desc = description.value;
                    }
                }
                await plugin.saveLinkedTask(
                    task,
                    patch,
                    selectedProjectId !== originalProjectId ? selectedProjectId : undefined,
                    scheduleChanged ? scheduleValue : undefined
                );
                this.close();
            } catch (error) {
                save.disabled = false;
                new Notice(error instanceof Error ? error.message : plugin.t("notice.syncFailed"));
            }
        };

        if (task.title) {
            window.setTimeout(() => {
                if (Platform.isMobile) return;
                title.focus();
            }, 50);
        }
    }

    onClose() {
        this.resize?.disconnect();
        this.resize = undefined;
        if (this.resizeListener && typeof window !== "undefined") {
            window.removeEventListener("resize", this.resizeListener);
            this.resizeListener = undefined;
        }
        this.projectPicker?.close();
        this.projectPicker = undefined;
        this.picker?.close();
        this.picker = undefined;
        this.contentEl.empty();
    }
}
