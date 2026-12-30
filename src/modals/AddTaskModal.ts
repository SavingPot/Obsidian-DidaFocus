import { App } from "obsidian";
import DidaFocusPlugin from "../main";
import { TaskScheduleInput } from "../types";
import { TaskComposerExtras, TaskComposerModal, TaskCreateProject } from "./TaskComposerModal";

export type { TaskCreateProject } from "./TaskComposerModal";

export interface AddTaskModalOptions {
    plugin: DidaFocusPlugin;
    projects: TaskCreateProject[];
    defaultProjectId?: string;
    /** 传入 null 表示以「未设置日期」打开（日期筛选为「不限」时）；未传则沿用默认今天。 */
    defaultDate?: Date | null;
    /** 预选排期（优先于 defaultDate）；显式传 null 表示以未设置日期打开。 */
    defaultSchedule?: TaskScheduleInput | null;
    triggerElement?: HTMLElement | null;
    scopeElement?: HTMLElement | null;
    heading?: string;
}

export class AddTaskModal {
    app: App;
    onSubmit: (
        title: string,
        project: TaskCreateProject,
        schedule: TaskScheduleInput,
        extras?: TaskComposerExtras
    ) => void | Promise<void>;
    options: AddTaskModalOptions;
    private modal: TaskComposerModal | null = null;

    constructor(
        app: App,
        onSubmit: (
            title: string,
            project: TaskCreateProject,
            schedule: TaskScheduleInput,
            extras?: TaskComposerExtras
        ) => void | Promise<void>,
        options: AddTaskModalOptions
    ) {
        this.app = app;
        this.onSubmit = onSubmit;
        this.options = options;
    }

    open(): void {
        this.modal = new TaskComposerModal({
            app: this.app,
            plugin: this.options.plugin,
            projects: this.options.projects,
            defaultProjectId: this.options.defaultProjectId,
            defaultDate: this.options.defaultDate,
            defaultSchedule: this.options.defaultSchedule,
            triggerElement: this.options.triggerElement || null,
            scopeElement: this.options.scopeElement || null,
            heading: this.options.heading,
            onSubmit: (title, project, schedule, extras) => {
                return this.onSubmit(title, project, schedule || { isAllDay: false }, extras);
            },
            onClose: () => {
                this.modal = null;
            }
        });
        this.modal.open();
    }

    close(): void {
        this.modal?.close();
        this.modal = null;
    }
}
