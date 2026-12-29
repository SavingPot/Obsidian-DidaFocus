import { Platform } from "obsidian";
import type DidaFocusPlugin from "../main";
import { ProjectMenuEntry, TaskMenuBase, addProjectMenuItems } from "./TaskMenuBase";

export interface ProjectPickerMenuOptions {
    plugin: DidaFocusPlugin;
    anchor: HTMLElement;
    /** 不传时使用插件当前可用清单（含收集箱，已过滤笔记清单）。 */
    projects?: ProjectMenuEntry[];
    currentProjectId?: string;
    onSelect: (project: ProjectMenuEntry) => void | Promise<void>;
    onClose?: () => void;
}

/**
 * 单层清单选择浮层：与右键菜单「移动到」/ 创建任务输入框的清单项共用
 * `TaskMenuBase` + `addProjectMenuItems`，统一图标、勾选与当前项禁用样式。
 */
const activeProjectPickerMenus = new WeakMap<HTMLElement, ProjectPickerMenu>();

export class ProjectPickerMenu extends TaskMenuBase {
    constructor(private options: ProjectPickerMenuOptions) {
        super();
    }

    protected onMenuClosed(): void {
        if (activeProjectPickerMenus.get(this.options.anchor) === this) {
            activeProjectPickerMenus.delete(this.options.anchor);
        }
        this.options.onClose?.();
    }

    open(): void {
        const { plugin, anchor } = this.options;
        const active = activeProjectPickerMenus.get(anchor);
        if (active) {
            activeProjectPickerMenus.delete(anchor);
            active.close();
            return;
        }
        const projects = (this.options.projects || plugin.getAvailableProjectConfigs())
            .map((project) => ({ id: project.id || "inbox", name: project.name || "" }));
        const root = this.createRoot("dida-task-context-menu dida-task-project-picker-menu", anchor);
        activeProjectPickerMenus.set(anchor, this);
        addProjectMenuItems(this, root, {
            projects,
            currentProjectId: this.options.currentProjectId || "",
            emptyLabel: plugin.t("taskContextMenu.parentPickerEmpty"),
            getLabel: (project) => plugin.getProjectDisplayName(project.name),
            getIcon: (project) => plugin.getProjectIconName(project.id, project.name),
            onSelect: async (project) => {
                this.close();
                await this.options.onSelect(project);
            }
        });
        if (Platform.isMobile) {
            this.placeMobileSheet(root, anchor);
            this.enableMobileBackdrop();
        } else {
            this.placeBelowAnchor(root, anchor);
        }
        this.activateRoot(root);
    }
}
