import { syntaxTree } from "@codemirror/language";
import { Extension, RangeSetBuilder } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from "@codemirror/view";
import { editorInfoField, MarkdownFileInfo, setIcon } from "obsidian";
import { parseTaskLine } from "../taskLineFormat";
import { Translator } from "../i18n";
import { acquireViewportSync, getVisibleViewport } from "../viewport";

interface NativeTaskActionDom {
    wrapper: HTMLElement;
    button: HTMLButtonElement;
}

type EditorInfo = MarkdownFileInfo | null | undefined;
type OpenAction = (info: EditorInfo, lineNumber: number, event?: MouseEvent) => void;
type UnlinkedClickAction = (info: EditorInfo, lineNumber: number, dom: NativeTaskActionDom) => void;
type AddAction = (info: EditorInfo, lineNumber: number) => void | Promise<void>;
type LocateAction = (info: EditorInfo, lineNumber: number, event?: MouseEvent) => void;

interface ArmedAddState extends NativeTaskActionDom {
    lineNumber: number;
    info: EditorInfo;
    expiresAt: number;
    timer: number;
    bubble: HTMLElement;
    reposition: () => void;
    releaseViewport: (() => void) | null;
}

type BubblePlacement = "top" | "bottom";

function positionBubble(bubble: HTMLElement, button: HTMLElement): void {
    try {
        const margin = 8;
        const gap = 6;
        const doc = bubble.ownerDocument || document;
        const win = doc.defaultView || window;
        const vp = getVisibleViewport(doc, win);
        const rect = button.getBoundingClientRect();
        const bw = bubble.offsetWidth;
        const bh = bubble.offsetHeight;
        const maxLeft = Math.max(vp.left + margin, vp.right - bw - margin);
        const left = Math.min(Math.max(vp.left + margin, rect.left + rect.width / 2 - bw / 2), maxLeft);
        let placement: BubblePlacement = "bottom";
        let top = rect.bottom + gap;
        if (top + bh > vp.bottom - margin) {
            placement = "top";
            top = rect.top - bh - gap;
            if (top < vp.top + margin) {
                placement = "bottom";
                top = Math.max(vp.top + margin, vp.bottom - bh - margin);
            }
        }
        top = Math.min(Math.max(vp.top + margin, top), Math.max(vp.top + margin, vp.bottom - bh - margin));
        bubble.dataset.placement = placement;
        bubble.style.left = `${Math.round(left)}px`;
        bubble.style.top = `${Math.round(top)}px`;
    } catch (t) { }
}

class NativeTaskActionWidget extends WidgetType {
    constructor(
        private lineNumber: number,
        private linked: boolean,
        private onOpen: OpenAction,
        private onUnlinkedClick: UnlinkedClickAction,
        private isArmed: (lineNumber: number) => boolean,
        private onDomAttachedWhileArmed: (lineNumber: number, dom: NativeTaskActionDom, info: EditorInfo) => void,
        private t: Translator
    ) {
        super();
    }

    eq(other: NativeTaskActionWidget) {
        return other.lineNumber === this.lineNumber && other.linked === this.linked;
    }

    toDOM(view: EditorView) {
        const wrapper = view.dom.ownerDocument.createElement("span");
        wrapper.className = "dida-native-task-action-widget-wrap";
        const button = view.dom.ownerDocument.createElement("button");
        button.type = "button";
        button.className = "dida-native-task-action-widget";
        button.setAttribute("aria-label", this.t(this.linked ? "nativeTask.openActions" : "nativeTask.addToDida"));
        setIcon(button, this.linked ? "circle-check" : "circle-plus");
        wrapper.appendChild(button);
        const dom: NativeTaskActionDom = { wrapper, button };
        const info = view.state.field(editorInfoField, false);
        if (!this.linked && this.isArmed(this.lineNumber)) {
            wrapper.classList.add("is-confirming");
            button.classList.add("is-confirming");
            this.onDomAttachedWhileArmed(this.lineNumber, dom, info);
        }
        button.onmousedown = event => event.preventDefault();
        button.onclick = event => {
            event.preventDefault();
            event.stopPropagation();
            if (this.linked) {
                this.onOpen(info, this.lineNumber, event);
            } else {
                this.onUnlinkedClick(info, this.lineNumber, dom);
            }
        };
        return wrapper;
    }

    ignoreEvent() {
        return true;
    }
}

function buildDecorations(
    view: EditorView,
    onOpen: OpenAction,
    onUnlinkedClick: UnlinkedClickAction,
    isArmed: (lineNumber: number) => boolean,
    onDomAttachedWhileArmed: (lineNumber: number, dom: NativeTaskActionDom, info: EditorInfo) => void,
    enabled: () => boolean,
    t: Translator
): DecorationSet {
    const builder = new RangeSetBuilder<Decoration>();
    if (!enabled() || !view.state.field(editorInfoField, false)?.editor) return builder.finish();
    const seen = new Set<number>();
    for (const range of view.visibleRanges) {
        let position = range.from;
        while (position <= range.to) {
            const line = view.state.doc.lineAt(position);
            if (!seen.has(line.number)) {
                seen.add(line.number);
                const parsed = parseTaskLine(line.text);
                if (parsed?.checkbox === " " && !/code|frontmatter/i.test(syntaxTree(view.state).resolveInner(line.from, 1).name)) {
                    builder.add(line.to, line.to, Decoration.widget({
                        widget: new NativeTaskActionWidget(
                            line.number - 1,
                            !!parsed.didaId,
                            onOpen,
                            onUnlinkedClick,
                            isArmed,
                            onDomAttachedWhileArmed,
                            t
                        ),
                        side: 1
                    }));
                }
            }
            if (line.to >= range.to) break;
            position = line.to + 1;
        }
    }
    return builder.finish();
}

export function createNativeTaskActionExtension(
    onOpen: OpenAction,
    enabled: () => boolean,
    t: Translator,
    onAddToDida?: AddAction,
    onLocateLinkedTask?: LocateAction
): Extension {
    let armed: ArmedAddState | null = null;
    let addInFlight = false;

    const resetArmed = () => {
        if (!armed) return;
        const current = armed;
        armed = null;
        window.clearTimeout(current.timer);
        window.removeEventListener("scroll", current.reposition, true);
        window.removeEventListener("resize", current.reposition);
        current.releaseViewport?.();
        current.releaseViewport = null;
        current.bubble.remove();
        current.wrapper.classList.remove("is-confirming");
        current.button.classList.remove("is-confirming");
    };

    const arm = (info: EditorInfo, lineNumber: number, dom: NativeTaskActionDom) => {
        resetArmed();
        const bubble = document.createElement("div");
        bubble.className = "dida-native-task-add-bubble";
        bubble.setAttribute("role", "tooltip");
        bubble.textContent = t("nativeTask.addToDidaConfirm");
        bubble.style.visibility = "hidden";
        document.body.appendChild(bubble);
        const reposition = () => {
            if (!armed || armed.bubble !== bubble) return;
            positionBubble(bubble, armed.button);
        };
        const timer = window.setTimeout(() => {
            if (armed && armed.lineNumber === lineNumber) resetArmed();
        }, 3000);
        armed = {
            lineNumber,
            info,
            expiresAt: Date.now() + 3000,
            timer,
            bubble,
            reposition,
            releaseViewport: null,
            ...dom
        };
        dom.wrapper.classList.add("is-confirming");
        dom.button.classList.add("is-confirming");
        positionBubble(bubble, dom.button);
        bubble.style.visibility = "";
        window.addEventListener("scroll", reposition, true);
        window.addEventListener("resize", reposition);
        const doc = bubble.ownerDocument || document;
        armed.releaseViewport = acquireViewportSync(doc, doc.defaultView || window, reposition);
    };

    const handleUnlinkedClick = (info: EditorInfo, lineNumber: number, dom: NativeTaskActionDom) => {
        if (addInFlight) return;
        if (armed && armed.lineNumber === lineNumber && Date.now() <= armed.expiresAt) {
            const actionInfo = info || armed.info;
            resetArmed();
            const result = onAddToDida?.(actionInfo, lineNumber);
            if (result && typeof (result as Promise<void>).finally === "function") {
                addInFlight = true;
                void (result as Promise<void>).finally(() => {
                    addInFlight = false;
                });
            }
            return;
        }
        arm(info, lineNumber, dom);
    };

    const isArmed = (lineNumber: number) => !!armed && armed.lineNumber === lineNumber && Date.now() <= armed.expiresAt;
    const onDomAttachedWhileArmed = (lineNumber: number, dom: NativeTaskActionDom, info: EditorInfo) => {
        if (!armed || armed.lineNumber !== lineNumber) return;
        armed.wrapper = dom.wrapper;
        armed.button = dom.button;
        if (info) armed.info = info;
        armed.reposition();
    };

    const actionPlugin = ViewPlugin.fromClass(class {
        decorations: DecorationSet;

        constructor(view: EditorView) {
            this.decorations = buildDecorations(view, onOpen, handleUnlinkedClick, isArmed, onDomAttachedWhileArmed, enabled, t);
        }

        update(update: ViewUpdate) {
            if (update.docChanged || update.viewportChanged) {
                this.decorations = buildDecorations(update.view, onOpen, handleUnlinkedClick, isArmed, onDomAttachedWhileArmed, enabled, t);
            }
        }
    }, {
        decorations: value => value.decorations
    });

    const linkClickHandler = EditorView.domEventHandlers({
        click(event, view) {
            if (!enabled() || !onLocateLinkedTask) return false;
            const target = event.target as HTMLElement | null;
            if (!target) return false;
            if (target.closest("a")) return false;
            if (!target.closest(".cm-link, .cm-url, .cm-hmd-internal-link, .cm-hmd-barelink")) return false;
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos == null) return false;
            const line = view.state.doc.lineAt(pos);
            const parsed = parseTaskLine(line.text);
            if (!parsed?.didaId) return false;
            event.preventDefault();
            event.stopPropagation();
            onLocateLinkedTask(view.state.field(editorInfoField, false), line.number - 1, event);
            return true;
        }
    });

    return [actionPlugin, linkClickHandler];
}
