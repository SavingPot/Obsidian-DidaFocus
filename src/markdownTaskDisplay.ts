import { setIcon, setTooltip } from "obsidian";
import { buildMarkdownTaskMetaItems } from "./markdownTaskDisplayModel";
import { ParsedTaskLine } from "./taskLineFormat";
import { renderTaskTitleContent } from "./taskCardRenderer";
import { applyTagHue, getTagColorClass } from "./tagColor";

export interface MarkdownTaskDisplayContext {
    getTagHue(tag: string): number | null | undefined;
    getProjectColor?(projectName: string, didaId?: string | null): string | null | undefined;
    openLinkLabel?: string;
    /** 点击日期 / 时间 chip 时打开日期选择器，参数为触发 chip 与当前行解析结果。 */
    onScheduleClick?(anchor: HTMLElement, parsed: ParsedTaskLine): void;
    onPriorityClick?(anchor: HTMLElement, parsed: ParsedTaskLine): void;
    onProjectClick?(anchor: HTMLElement, parsed: ParsedTaskLine): void;
    /** Ctrl/Cmd + 单击属性 chip 时在侧边栏定位任务。 */
    onRevealSidebar?(parsed: ParsedTaskLine): void;
}

export function createMarkdownTaskLink(href: string, label: string): HTMLAnchorElement {
    const link = document.createElement("a");
    link.className = "dida-md-task-link";
    link.setAttribute("href", href);
    link.setAttribute("aria-label", label);
    setTooltip(link, label);
    setIcon(link, "link");
    return link;
}

export function renderMarkdownTaskMeta(
    container: HTMLElement,
    parsed: ParsedTaskLine,
    context: MarkdownTaskDisplayContext
): HTMLElement | null {
    const items = buildMarkdownTaskMetaItems(parsed);
    if (items.length === 0) return null;
    const meta = document.createElement("span");
    meta.className = "dida-md-meta";
    for (const item of items) {
        const chip = document.createElement("span");
        chip.className = `dida-md-meta-chip dida-md-meta-${item.kind}${item.className ? " " + item.className : ""}`;
        if (item.ariaLabel) chip.setAttribute("aria-label", item.ariaLabel);
        const icon = document.createElement("span");
        icon.className = "dida-md-meta-icon";
        setIcon(icon, item.icon);
        chip.appendChild(icon);
        if (item.text) {
            const text = document.createElement("span");
            text.className = "dida-md-meta-text";
            text.textContent = item.text;
            chip.appendChild(text);
        }
        if (item.kind === "project" && context.getProjectColor) {
            const color = context.getProjectColor(item.text, parsed.didaId);
            if (color) chip.style.setProperty("--dida-md-project-color", color);
        }
        let activate: (() => void) | null = null;
        if ((item.kind === "date" || item.kind === "time" || item.kind === "repeat") && context.onScheduleClick) {
            activate = () => context.onScheduleClick!(chip, parsed);
        } else if (item.kind === "priority" && context.onPriorityClick) {
            activate = () => context.onPriorityClick!(chip, parsed);
        } else if (item.kind === "project" && context.onProjectClick) {
            activate = () => context.onProjectClick!(chip, parsed);
        }
        if (activate) {
            chip.classList.add("dida-md-meta-clickable");
            chip.setAttribute("role", "button");
            chip.setAttribute("tabindex", "0");
            const handleActivate = (event: Event) => {
                event.preventDefault();
                event.stopPropagation();
                if (event instanceof MouseEvent && (event.ctrlKey || event.metaKey) && context.onRevealSidebar) {
                    context.onRevealSidebar(parsed);
                    return;
                }
                activate!();
            };
            chip.addEventListener("click", handleActivate);
            chip.addEventListener("keydown", (event) => {
                if (event.key === "Enter" || event.key === " ") handleActivate(event);
            });
        }
        meta.appendChild(chip);
    }
    container.appendChild(meta);
    return meta;
}

export function renderMarkdownTaskTags(
    container: HTMLElement,
    parsed: ParsedTaskLine,
    context: MarkdownTaskDisplayContext
): HTMLElement | null {
    const tags = Array.isArray(parsed.tags) ? parsed.tags.filter((tag) => !!tag && tag.trim()) : [];
    if (tags.length === 0) return null;
    const row = document.createElement("span");
    row.className = "dida-md-task-tags";
    for (const tag of tags) {
        const chip = document.createElement("span");
        chip.className = `dida-task-tag-chip ${getTagColorClass(tag)}`;
        chip.textContent = tag;
        applyTagHue(chip, context.getTagHue(tag));
        row.appendChild(chip);
    }
    container.appendChild(row);
    return row;
}

/** 实时预览折叠控件内容：链接按钮 + DidaFocus 风格 meta + 标签 chips。 */
export function renderMarkdownTaskInline(
    container: HTMLElement,
    parsed: ParsedTaskLine,
    context: MarkdownTaskDisplayContext
): void {
    if (parsed.didaId) {
        container.appendChild(createMarkdownTaskLink(
            `obsidian://dida-task?didaId=${parsed.didaId}`,
            context.openLinkLabel || "DidaFocus"
        ));
    }
    renderMarkdownTaskMeta(container, parsed, context);
    renderMarkdownTaskTags(container, parsed, context);
}

/** 阅读视图的任务行内容：标题 + 链接按钮 + DidaFocus 风格 meta chips + 标签 chips。 */
export function renderMarkdownTaskContent(
    container: HTMLElement,
    parsed: ParsedTaskLine,
    context: MarkdownTaskDisplayContext
): void {
    const titleRow = document.createElement("div");
    titleRow.className = "dida-md-title-row";
    const title = document.createElement("span");
    title.className = "dida-md-title";
    if (parsed.checkbox === "x") title.classList.add("dida-md-task-completed");
    renderTaskTitleContent(title, parsed.title);
    titleRow.appendChild(title);
    if (parsed.didaId) {
        titleRow.appendChild(createMarkdownTaskLink(
            `obsidian://dida-task?didaId=${parsed.didaId}`,
            context.openLinkLabel || "DidaFocus"
        ));
    }
    container.appendChild(titleRow);
    renderMarkdownTaskMeta(container, parsed, context);
    renderMarkdownTaskTags(container, parsed, context);
}
