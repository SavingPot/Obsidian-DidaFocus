/**
 * 手机端虚拟键盘与可视视口工具（不依赖 obsidian / layerManager，避免循环依赖）。
 *
 * 移动端软键盘通常只缩小 visualViewport，不会改变 layout viewport 的 innerHeight，
 * 所以浮层定位、最大化高度和固定底部元素都不能直接按 innerHeight / 100vh 计算。
 * Obsidian 手机端还会通过 :root 的 `--keyboard-height` 缩小 .app-container，
 * 此时两个 viewport 都可能不变，必须同时读取该变量。
 */

export const VIEWPORT_HEIGHT_CSS_VAR = "--dida-viewport-height";
export const VIEWPORT_WIDTH_CSS_VAR = "--dida-viewport-width";
export const VIEWPORT_TOP_CSS_VAR = "--dida-viewport-top";
export const VIEWPORT_BOTTOM_INSET_CSS_VAR = "--dida-viewport-bottom-inset";
export const KEYBOARD_INSET_CSS_VAR = "--dida-keyboard-inset";
export const KEYBOARD_OPEN_BODY_CLASS = "dida-keyboard-open";

const MIN_KEYBOARD_INSET = 80;
const PINCH_ZOOM_THRESHOLD = 1.05;

export type ViewportChangeReason =
    | "window-resize"
    | "visual-resize"
    | "visual-scroll"
    | "keyboard"
    | "focus"
    | "focusout"
    | "orientation";

export interface VisibleViewport {
    /** layout viewport 尺寸（window.innerWidth / innerHeight）。 */
    layoutWidth: number;
    layoutHeight: number;
    /** 当前可见区域（layout 坐标系，已扣除虚拟键盘与底部导航栏）。 */
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    /** layout 底边到可用底边的距离（键盘或导航栏）。 */
    bottomInset: number;
    /** 软键盘占用的高度（visualViewport 比 layout 小出的部分）。 */
    keyboardInset: number;
    keyboardOpen: boolean;
    hasVisualViewport: boolean;
}

export interface ViewportChangeInfo {
    doc: Document;
    win: Window | null;
    viewport: VisibleViewport;
    previous: VisibleViewport | null;
    reason: ViewportChangeReason;
}

/**
 * 手机端底部导航栏从视口底边向上占据的高度（px）；桌面端或导航栏隐藏时为 0。
 * 浮层 / 菜单定位时用 `innerHeight - inset` 作为可用底边，避免被导航栏盖住。
 */
export function getMobileBottomInset(doc?: Document | null, win?: Window | null): number {
    const ownerDoc = doc || (typeof document !== "undefined" ? document : null);
    if (!ownerDoc) return 0;
    const ownerWin = win || ownerDoc.defaultView || (typeof window !== "undefined" ? window : null);
    if (!ownerWin) return 0;
    if (typeof ownerDoc.querySelectorAll !== "function" || typeof ownerWin.getComputedStyle !== "function") return 0;
    const body = ownerDoc.body;
    if (!body || !body.classList) return 0;

    const navbars = ownerDoc.querySelectorAll<HTMLElement>(".mobile-navbar");
    if (navbars.length > 0) {
        for (const navbar of Array.from(navbars)) {
            const style = ownerWin.getComputedStyle(navbar);
            if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
            const rect = navbar.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (rect.top >= ownerWin.innerHeight) continue;
            return Math.max(0, Math.ceil(ownerWin.innerHeight - rect.top));
        }
        return 0;
    }

    // 侧边栏独立 WebView 等场景可能没有导航栏节点，按 Obsidian 的 CSS 变量估算。
    if (!body.classList.contains("is-mobile") && !body.classList.contains("is-phone")) return 0;
    if (body.classList.contains("is-tablet") || body.classList.contains("has-native-bar") || body.classList.contains("is-hidden-nav")) return 0;
    const computed = ownerWin.getComputedStyle(body);
    const height = parseFloat(computed.getPropertyValue("--navbar-height"));
    if (!Number.isFinite(height) || height <= 0) return 0;
    if (body.classList.contains("is-floating-nav")) {
        const offset = parseFloat(computed.getPropertyValue("--navbar-bottom-offset"));
        return height + (Number.isFinite(offset) ? Math.max(0, offset) : 0);
    }
    return height;
}

function readLayoutSize(doc: Document | null, win: Window | null): { width: number; height: number } {
    const docEl = (doc as unknown as { documentElement?: { clientWidth?: number; clientHeight?: number } } | null)?.documentElement;
    const rawWidth = Number(win?.innerWidth) || Number(docEl?.clientWidth) || 0;
    const rawHeight = Number(win?.innerHeight) || Number(docEl?.clientHeight) || 0;
    return {
        width: Math.max(0, Math.round(rawWidth)),
        height: Math.max(0, Math.round(rawHeight))
    };
}

function clamp(value: number, min: number, max: number): number {
    if (max < min) return min;
    return Math.min(Math.max(value, min), max);
}

const OBSIDIAN_KEYBOARD_HEIGHT_CSS_VAR = "--keyboard-height";

/**
 * Obsidian 手机端（Capacitor Keyboard）保持 layout / visual viewport 不变，
 * 而是把键盘高度写到 :root 的 `--keyboard-height` 并缩小 `.app-container`。
 * 挂在 body 下的 fixed 浮层不在 .app-container 内，必须自己按这个变量让出键盘区域。
 */
function readCssKeyboardHeight(doc: Document | null, win: Window | null): number {
    if (!doc) return 0;
    const root = (doc as unknown as { documentElement?: HTMLElement | null }).documentElement || doc.body;
    if (!root) return 0;
    let raw = "";
    try {
        if (win && typeof win.getComputedStyle === "function") {
            raw = win.getComputedStyle(root).getPropertyValue(OBSIDIAN_KEYBOARD_HEIGHT_CSS_VAR) || "";
        }
    } catch (error) {
        raw = "";
    }
    if (!raw) {
        const style = root.style as CSSStyleDeclaration | undefined;
        if (style && typeof style.getPropertyValue === "function") {
            raw = style.getPropertyValue(OBSIDIAN_KEYBOARD_HEIGHT_CSS_VAR) || "";
        }
    }
    if (!raw) return 0;
    const value = parseFloat(raw);
    return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * 计算当前真正可见的视口（layout 坐标，可直接与 getBoundingClientRect() 对齐）。
 *
 * - visualViewport 缩小（软键盘）时用其 height/offsetTop 作为可见区域；
 * - 双指缩放（scale > 1.05）时忽略 visualViewport，避免把缩放当成键盘；
 * - iOS 键盘收起后偶尔残留 offsetTop：高度已恢复时强制 top/left 归零；
 * - 底部导航栏与键盘取较小者作为可用底边，避免重复扣减。
 */
export function getVisibleViewport(doc?: Document | null, win?: Window | null): VisibleViewport {
    const ownerDoc = doc || (typeof document !== "undefined" ? document : null);
    const ownerWin = win || ownerDoc?.defaultView || (typeof window !== "undefined" ? window : null);
    const { width: layoutWidth, height: layoutHeight } = readLayoutSize(ownerDoc, ownerWin);

    const vv = (ownerWin as unknown as { visualViewport?: any } | null)?.visualViewport;
    const hasVisualViewport = !!vv && Number.isFinite(Number(vv.width)) && Number.isFinite(Number(vv.height)) && Number(vv.height) > 0;
    const scale = Number(vv?.scale);
    const zoomed = hasVisualViewport && Number.isFinite(scale) && scale > PINCH_ZOOM_THRESHOLD;

    let visualLeft = 0;
    let visualTop = 0;
    let visualWidth = layoutWidth;
    let visualHeight = layoutHeight;

    if (hasVisualViewport && !zoomed && layoutWidth > 0 && layoutHeight > 0) {
        const vvWidth = Math.max(0, Math.min(layoutWidth, Number(vv.width) || layoutWidth));
        const vvHeight = Math.max(0, Math.min(layoutHeight, Number(vv.height) || layoutHeight));
        if (layoutHeight - vvHeight > 1) {
            visualHeight = vvHeight;
            visualTop = clamp(Number(vv.offsetTop) || 0, 0, Math.max(0, layoutHeight - visualHeight));
            if (layoutWidth - vvWidth > 1) {
                visualWidth = vvWidth;
                visualLeft = clamp(Number(vv.offsetLeft) || 0, 0, Math.max(0, layoutWidth - visualWidth));
            }
        }
    }

    const visualKeyboardInset = Math.max(0, Math.round(layoutHeight - visualHeight));
    const cssKeyboardInset = layoutHeight > 0 ? readCssKeyboardHeight(ownerDoc, ownerWin) : 0;
    const keyboardInset = Math.max(visualKeyboardInset, cssKeyboardInset);
    const keyboardOpen = keyboardInset >= MIN_KEYBOARD_INSET;

    // 键盘弹出时底部导航栏被键盘遮住 / 上移，不再参与底边扣减，否则可能与键盘重复扣减。
    const navInset = keyboardOpen ? 0 : getMobileBottomInset(ownerDoc, ownerWin);
    const navTop = layoutHeight > 0 ? Math.max(0, layoutHeight - navInset) : 0;
    const cssKeyboardTop = layoutHeight > 0 ? Math.max(0, layoutHeight - cssKeyboardInset) : visualTop + visualHeight;
    const visualBottom = visualTop + visualHeight;
    const usableTop = Math.max(0, visualTop);
    const usableBottom = Math.max(
        usableTop,
        Math.min(visualBottom, layoutHeight > 0 ? Math.min(layoutHeight, navTop, cssKeyboardTop) : visualBottom)
    );
    const usableLeft = Math.max(0, visualLeft);
    const usableRight = Math.max(usableLeft, Math.min(layoutWidth, visualLeft + visualWidth));
    const bottomInset = Math.max(0, Math.round(layoutHeight - usableBottom));

    return {
        layoutWidth,
        layoutHeight,
        left: Math.round(usableLeft),
        top: Math.round(usableTop),
        right: Math.round(usableRight),
        bottom: Math.round(usableBottom),
        width: Math.max(0, Math.round(usableRight - usableLeft)),
        height: Math.max(0, Math.round(usableBottom - usableTop)),
        bottomInset,
        keyboardInset,
        keyboardOpen,
        hasVisualViewport
    };
}

function viewportSignature(vp: VisibleViewport): string {
    return [
        vp.layoutWidth,
        vp.layoutHeight,
        vp.left,
        vp.top,
        vp.right,
        vp.bottom,
        vp.bottomInset,
        vp.keyboardInset,
        vp.keyboardOpen
    ].join(",");
}

function syncBodyClass(doc: Document, active: boolean): void {
    const classList = doc.body?.classList;
    if (!classList) return;
    if (typeof classList.toggle === "function") {
        classList.toggle(KEYBOARD_OPEN_BODY_CLASS, active);
        return;
    }
    if (active && typeof classList.add === "function") classList.add(KEYBOARD_OPEN_BODY_CLASS);
    if (!active && typeof classList.remove === "function") classList.remove(KEYBOARD_OPEN_BODY_CLASS);
}

export function syncViewportCss(doc: Document | null | undefined, viewport?: VisibleViewport): void {
    if (!doc) return;
    const vp = viewport || getVisibleViewport(doc);
    const target = (doc as unknown as { documentElement?: HTMLElement | null }).documentElement || doc.body;
    const style = target?.style;
    if (style && typeof style.setProperty === "function") {
        style.setProperty(VIEWPORT_HEIGHT_CSS_VAR, `${vp.height}px`);
        style.setProperty(VIEWPORT_WIDTH_CSS_VAR, `${vp.width}px`);
        style.setProperty(VIEWPORT_TOP_CSS_VAR, `${vp.top}px`);
        style.setProperty(VIEWPORT_BOTTOM_INSET_CSS_VAR, `${vp.bottomInset}px`);
        style.setProperty(KEYBOARD_INSET_CSS_VAR, `${vp.keyboardInset}px`);
    }
    syncBodyClass(doc, vp.keyboardOpen);
}

function clearViewportCss(doc: Document | null | undefined): void {
    if (!doc) return;
    const target = (doc as unknown as { documentElement?: HTMLElement | null }).documentElement || doc.body;
    const style = target?.style;
    if (style && typeof style.removeProperty === "function") {
        style.removeProperty(VIEWPORT_HEIGHT_CSS_VAR);
        style.removeProperty(VIEWPORT_WIDTH_CSS_VAR);
        style.removeProperty(VIEWPORT_TOP_CSS_VAR);
        style.removeProperty(VIEWPORT_BOTTOM_INSET_CSS_VAR);
        style.removeProperty(KEYBOARD_INSET_CSS_VAR);
    }
    syncBodyClass(doc, false);
}

type ViewportListener = (info: ViewportChangeInfo) => void;

interface ViewportWatcher {
    doc: Document;
    win: Window | null;
    refCount: number;
    listeners: Set<ViewportListener>;
    lastViewport: VisibleViewport | null;
    lastSignature: string;
    timers: Set<ReturnType<typeof setTimeout>>;
    detach: () => void;
}

const watchers = new Map<Document, ViewportWatcher>();

function isEditableTarget(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    if (!el) return false;
    if (el.isContentEditable) return true;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    const closestEditable = typeof el.closest === "function" ? el.closest("input, textarea, select, [contenteditable='true']") : null;
    return !!closestEditable;
}

function createWatcher(doc: Document, win: Window | null, initialViewport: VisibleViewport): ViewportWatcher {
    const timers = new Set<ReturnType<typeof setTimeout>>();

    const setTimer = (fn: () => void, ms: number) => {
        let timeout: ReturnType<typeof setTimeout>;
        timeout = setTimeout(() => {
            timers.delete(timeout);
            fn();
        }, ms);
        timers.add(timeout);
        return timeout;
    };
    const clearTimers = () => {
        timers.forEach((timer) => clearTimeout(timer));
        timers.clear();
    };

    const watcher: ViewportWatcher = {
        doc,
        win,
        refCount: 0,
        listeners: new Set(),
        lastViewport: initialViewport,
        lastSignature: viewportSignature(initialViewport),
        timers,
        detach: () => { }
    };

    const notify = (reason: ViewportChangeReason, force: boolean) => {
        const viewport = getVisibleViewport(doc, win);
        const signature = viewportSignature(viewport);
        const changed = signature !== watcher.lastSignature;
        const previous = watcher.lastViewport;
        watcher.lastViewport = viewport;
        watcher.lastSignature = signature;
        if (!changed && !force) return;
        syncViewportCss(doc, viewport);
        if (watcher.listeners.size === 0) return;
        const info: ViewportChangeInfo = { doc, win, viewport, previous, reason };
        for (const cb of Array.from(watcher.listeners)) {
            try {
                cb(info);
            } catch (error) {
                // 单个订阅者失败不能影响其他浮层重定位
            }
        }
    };

    const scheduleFocusChecks = (reason: ViewportChangeReason) => {
        clearTimers();
        [60, 180, 360, 620].forEach((delay) => setTimer(() => notify(reason, false), delay));
    };

    const onWindowResize = () => notify("window-resize", true);
    const onOrientationChange = () => {
        notify("orientation", false);
        scheduleFocusChecks("orientation");
    };
    const onVisualResize = () => notify("visual-resize", false);
    const onVisualScroll = () => notify("visual-scroll", false);
    const onKeyboardChange = () => {
        notify("keyboard", false);
        scheduleFocusChecks("keyboard");
    };
    const onFocusIn = (event: Event) => {
        if (!isEditableTarget(event.target)) return;
        notify("focus", false);
        scheduleFocusChecks("focus");
    };
    const onFocusOut = (event: Event) => {
        if (!isEditableTarget(event.target)) return;
        scheduleFocusChecks("focusout");
    };

    const KEYBOARD_EVENTS = ["keyboardWillShow", "keyboardDidShow", "keyboardWillHide", "keyboardDidHide"];
    let keyboardObserver: MutationObserver | null = null;
    const ObserverCtor = (win as unknown as { MutationObserver?: typeof MutationObserver } | null)?.MutationObserver
        || (typeof MutationObserver !== "undefined" ? MutationObserver : undefined);
    if (ObserverCtor) {
        const observeTarget = (doc as unknown as { documentElement?: Element | null }).documentElement || doc.body;
        if (observeTarget) {
            try {
                const observer = new ObserverCtor(() => notify("keyboard", false));
                observer.observe(observeTarget, { attributes: true, attributeFilter: ["style"] });
                keyboardObserver = observer;
            } catch (error) {
                keyboardObserver = null;
            }
        }
    }

    const vv = (win as unknown as { visualViewport?: any } | null)?.visualViewport;
    doc.addEventListener("focusin", onFocusIn, true);
    doc.addEventListener("focusout", onFocusOut, true);
    if (win) {
        win.addEventListener("resize", onWindowResize);
        win.addEventListener("orientationchange", onOrientationChange);
        KEYBOARD_EVENTS.forEach((name) => win.addEventListener(name, onKeyboardChange));
    }
    if (vv && typeof vv.addEventListener === "function") {
        vv.addEventListener("resize", onVisualResize);
        vv.addEventListener("scroll", onVisualScroll);
    }

    watcher.detach = () => {
        clearTimers();
        doc.removeEventListener("focusin", onFocusIn, true);
        doc.removeEventListener("focusout", onFocusOut, true);
        if (win) {
            win.removeEventListener("resize", onWindowResize);
            win.removeEventListener("orientationchange", onOrientationChange);
            KEYBOARD_EVENTS.forEach((name) => win.removeEventListener(name, onKeyboardChange));
        }
        if (keyboardObserver) {
            keyboardObserver.disconnect();
            keyboardObserver = null;
        }
        if (vv && typeof vv.removeEventListener === "function") {
            vv.removeEventListener("resize", onVisualResize);
            vv.removeEventListener("scroll", onVisualScroll);
        }
    };
    return watcher;
}

/**
 * 开始同步某个文档的可视视口（CSS 变量 + visualViewport 变化通知）。
 * 返回释放函数；同一文档可多次获取（引用计数），最后一个释放时移除监听与 CSS 变量。
 */
export function acquireViewportSync(
    doc?: Document | null,
    win?: Window | null,
    onChange?: ViewportListener
): () => void {
    const ownerDoc = doc || (typeof document !== "undefined" ? document : null);
    if (!ownerDoc) return () => { };
    const ownerWin = win || ownerDoc.defaultView || (typeof window !== "undefined" ? window : null);
    const initial = getVisibleViewport(ownerDoc, ownerWin);
    let watcher = watchers.get(ownerDoc);
    if (!watcher) {
        watcher = createWatcher(ownerDoc, ownerWin, initial);
        watchers.set(ownerDoc, watcher);
    }
    watcher.refCount += 1;
    if (onChange) watcher.listeners.add(onChange);
    syncViewportCss(ownerDoc, initial);

    let released = false;
    return () => {
        if (released) return;
        released = true;
        if (onChange) watcher!.listeners.delete(onChange);
        watcher!.refCount -= 1;
        if (watcher!.refCount <= 0) {
            watcher!.detach();
            watchers.delete(ownerDoc);
            clearViewportCss(ownerDoc);
        }
    };
}

function isScrollableElement(el: HTMLElement, win: Window | null): boolean {
    if (!win || typeof win.getComputedStyle !== "function") return false;
    let style: CSSStyleDeclaration;
    try {
        style = win.getComputedStyle(el);
    } catch (error) {
        return false;
    }
    const overflowY = style?.overflowY;
    if (overflowY !== "auto" && overflowY !== "scroll" && overflowY !== "overlay") return false;
    return el.scrollHeight > el.clientHeight + 1;
}

/**
 * 视口变化 / 浮层重定位后，把当前聚焦的输入框滚回可见区域。
 * 只滚动输入框所在的可滚动祖先（浮层内部），不滚动页面本身。
 */
export function ensureFocusedElementVisible(
    doc?: Document | null,
    viewport?: VisibleViewport,
    activeElement?: HTMLElement | null
): void {
    const ownerDoc = doc || (typeof document !== "undefined" ? document : null);
    if (!ownerDoc) return;
    const active = activeElement || (ownerDoc.activeElement as HTMLElement | null);
    if (!active || active === ownerDoc.body) return;
    const tag = (active.tagName || "").toUpperCase();
    if (!(tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active.isContentEditable)) return;
    if (typeof active.getBoundingClientRect !== "function") return;

    const win = ownerDoc.defaultView || (typeof window !== "undefined" ? window : null);
    const vp = viewport || getVisibleViewport(ownerDoc, win);
    const rect = active.getBoundingClientRect();
    if (!rect || (rect.width <= 0 && rect.height <= 0)) return;
    const margin = 12;
    if (rect.top >= vp.top + margin && rect.bottom <= vp.bottom - margin) return;

    let ancestor = active.parentElement;
    const body = ownerDoc.body;
    while (ancestor && ancestor !== body && ancestor !== ownerDoc.documentElement) {
        if (isScrollableElement(ancestor, win)) {
            const scRect = ancestor.getBoundingClientRect();
            const visibleTop = Math.max(scRect.top, vp.top) + margin;
            const visibleBottom = Math.min(scRect.bottom, vp.bottom) - margin;
            if (visibleBottom <= visibleTop) break;
            if (rect.bottom > visibleBottom) {
                ancestor.scrollTop += rect.bottom - visibleBottom;
            } else if (rect.top < visibleTop) {
                ancestor.scrollTop -= visibleTop - rect.top;
            }
            return;
        }
        ancestor = ancestor.parentElement;
    }
}
