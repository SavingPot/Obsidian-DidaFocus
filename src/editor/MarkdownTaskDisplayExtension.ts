import { syntaxTree } from "@codemirror/language";
import { Extension, RangeSetBuilder } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { ParsedTaskLine, parseTaskLine } from "../taskLineFormat";
import { getTaskPriorityClassName } from "../taskViewModel";

const DIDA_LINK_MATCH_RE = /\[[^\]]*\]\(obsidian:\/\/dida-task\?[^)]*\)/;

class MarkdownTaskInlineWidget extends WidgetType {
    constructor(
        private parsed: ParsedTaskLine,
        private signature: string,
        private renderInline: (parsed: ParsedTaskLine, container: HTMLElement) => void
    ) {
        super();
    }

    eq(other: MarkdownTaskInlineWidget): boolean {
        return other.signature === this.signature;
    }

    toDOM(): HTMLElement {
        const container = document.createElement("span");
        container.className = "dida-md-cm-meta";
        this.renderInline(this.parsed, container);
        return container;
    }

    ignoreEvent(): boolean {
        return true;
    }
}

function findLinkRangeStart(text: string): number {
    const match = text.match(DIDA_LINK_MATCH_RE);
    if (!match || match.index === undefined) return -1;
    let start = match.index;
    if (start > 0 && /\s/.test(text[start - 1])) start -= 1;
    return start;
}

function buildDecorations(
    view: EditorView,
    enabled: () => boolean,
    renderInline: (parsed: ParsedTaskLine, container: HTMLElement) => void
): DecorationSet {
    const builder = new RangeSetBuilder<Decoration>();
    if (!enabled()) return builder.finish();
    const seen = new Set<number>();
    for (const range of view.visibleRanges) {
        let position = range.from;
        while (position <= range.to) {
            const line = view.state.doc.lineAt(position);
            if (!seen.has(line.number)) {
                seen.add(line.number);
                const parsed = parseTaskLine(line.text);
                const inCode = parsed?.didaId
                    ? /code|frontmatter/i.test(syntaxTree(view.state).resolveInner(line.from, 1).name)
                    : false;
                if (parsed?.didaId && !inCode) {
                    const priorityClass = getTaskPriorityClassName(parsed.priority);
                    const lineClass = [
                        "dida-md-cm-task",
                        parsed.checkbox === "x" ? "is-completed" : "",
                        priorityClass
                    ].filter(Boolean).join(" ");
                    builder.add(line.from, line.from, Decoration.line({ attributes: { class: lineClass } }));
                    const linkStart = findLinkRangeStart(line.text);
                    if (linkStart >= 0 && linkStart < line.text.length) {
                        const from = line.from + linkStart;
                        const to = line.to;
                        const selectionInside = view.state.selection.ranges.some(
                            (selection) => selection.from <= to && selection.to >= from
                        );
                        if (!selectionInside) {
                            builder.add(from, to, Decoration.replace({
                                widget: new MarkdownTaskInlineWidget(
                                    parsed,
                                    line.text.slice(linkStart),
                                    renderInline
                                )
                            }));
                        }
                    }
                }
            }
            if (line.to >= range.to) break;
            position = line.to + 1;
        }
    }
    return builder.finish();
}

/** 实时预览里把 Dida 链接折叠成按钮、元数据折叠为 DidaFocus 风格 chip；不改文档内容。 */
export function createMarkdownTaskDisplayExtension(
    enabled: () => boolean,
    renderInline: (parsed: ParsedTaskLine, container: HTMLElement) => void
): Extension {
    const plugin = ViewPlugin.fromClass(class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
            this.decorations = buildDecorations(view, enabled, renderInline);
        }

        update(update: ViewUpdate) {
            if (update.docChanged || update.viewportChanged || update.selectionSet) {
                this.decorations = buildDecorations(update.view, enabled, renderInline);
            }
        }
    }, {
        decorations: value => value.decorations
    });
    return plugin;
}
