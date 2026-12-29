import type { Menu } from "obsidian";
import type DidaFocusPlugin from "../main";
import type { MessageKey } from "../i18n";
import { setIconElement } from "../utils";

export type TaskPriorityKind = "high" | "medium" | "low" | "none";

export function getTaskPriorityKind(priority: number | null | undefined): TaskPriorityKind {
    if (priority === 5) return "high";
    if (priority === 3) return "medium";
    if (priority === 1) return "low";
    return "none";
}

export const TASK_PRIORITY_MENU_OPTIONS: Array<{ value: number; labelKey: MessageKey }> = [
    { value: 5, labelKey: "taskView.priorityMenuHigh" },
    { value: 3, labelKey: "taskView.priorityMenuMedium" },
    { value: 1, labelKey: "taskView.priorityMenuLow" },
    { value: 0, labelKey: "taskView.priorityNone" }
];

/** 原生 Menu 里的彩色优先级旗帜标题（Obsidian 原生 setIcon 只有单色，所以用自定义标题片段）。 */
export function buildPriorityMenuTitle(label: string, priority: number): DocumentFragment {
    const fragment = document.createDocumentFragment();
    const iconEl = document.createElement("span");
    iconEl.className = `dida-priority-menu-icon dida-priority-menu-icon-${getTaskPriorityKind(priority)}`;
    setIconElement(iconEl, "flag");
    fragment.appendChild(iconEl);
    fragment.appendChild(document.createTextNode(label));
    return fragment;
}

/** 所有原生优先级菜单统一使用彩色旗帜标题与相同文案。 */
export function addTaskPriorityMenuItems(
    menu: Menu,
    plugin: DidaFocusPlugin,
    currentPriority: number | null,
    onSelect: (priority: number) => void | Promise<void>
): void {
    for (const option of TASK_PRIORITY_MENU_OPTIONS) {
        const label = plugin.t(option.labelKey);
        menu.addItem((item) => item
            .setTitle(buildPriorityMenuTitle(label, option.value))
            .setChecked(currentPriority !== null && currentPriority === option.value)
            .onClick(async () => {
                await onSelect(option.value);
            }));
    }
}
