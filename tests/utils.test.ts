import { strict as assert } from "assert";
import Module from "node:module";

const originalLoad = (Module as any)._load;
(Module as any)._load = function (request: string, parent: unknown, isMain: boolean) {
    if (request === "obsidian") {
        return { setIcon: () => { } };
    }
    return originalLoad.call(this, request, parent, isMain);
};

const {
    normalizePomodoroPresetMinutes,
    normalizePomodoroCompletionHistory,
    getTimerRemainingSeconds,
    getMobileBottomInset,
    getVisibleViewport,
    ensureFocusedElementVisible,
    compareVersions,
    compareProjectGroups,
    translateRepeatFlag,
    isStatutoryRepeatFlag,
    safeDecode,
    formatCompletedTime,
    normalizeRemoteCompletedTime,
    normalizeRemoteSortOrder,
    ensureTaskCompletedTime,
    elevateMenuAboveLayers
} = require("../src/utils");
const { layerManager, LAYER_Z } = require("../src/layerManager");

assert.deepEqual(normalizePomodoroPresetMinutes([25, "40", 25, 0, 120] as any, 1, 90, [15, 25]), [25, 40]);
assert.deepEqual(normalizePomodoroPresetMinutes([], 1, 90, [15, 25]), [15, 25]);

assert.deepEqual(normalizePomodoroCompletionHistory({
    "2026-06-24": { sessions: "2" as any, minutes: "50" as any },
    "bad-key": { sessions: 9, minutes: 9 },
    "2026-06-25": { sessions: -1, minutes: NaN }
}), {
    "2026-06-24": { sessions: 2, minutes: 50 },
    "2026-06-25": { sessions: 0, minutes: 0 }
});

assert.equal(getTimerRemainingSeconds(61_000, 1_000), 60);
assert.equal(getTimerRemainingSeconds(1_001, 1_000), 1);
assert.equal(getTimerRemainingSeconds(999, 1_000), 0);

assert.equal(compareVersions("1.5.4", "1.5.3"), 1);
assert.equal(compareVersions("1.5", "1.5.0"), 0);
assert.equal(compareVersions("1.4.9", "1.5.0"), -1);
assert.deepEqual(translateRepeatFlag("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE"), { label: "Every 2 weeks on Mon, Wed", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE", "zh"), { label: "每 2 周的 周一、周三", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("RRULE:FREQ=DAILY", "en"), { label: "Daily", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("RRULE:FREQ=DAILY", "zh"), { label: "每天", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15", "en"), { label: "Monthly on day 15", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("RRULE:FREQ=YEARLY;INTERVAL=1;BYMONTH=3;BYMONTHDAY=5", "zh"), { label: "每年 3 月 5 日", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("RRULE:FREQ=DAILY;INTERVAL=1;TT_SKIP=HOLIDAY,WEEKEND", "zh"), { label: "法定工作日", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("RRULE:FREQ=DAILY;INTERVAL=1;TT_SKIP=WEEKEND,HOLIDAY", "en"), { label: "Statutory workdays", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("RRULE:FREQ=DAILY;INTERVAL=1;TT_SKIP=OFFICIAL_WORKDAY", "zh"), { label: "法定节假日", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("ERULE:NAME=FORGETTINGCURVE;CYCLE=0", "zh"), { label: "艾宾浩斯记忆法", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("ERULE:NAME=FORGETTINGCURVE;CYCLE=3", "en"), { label: "Ebbinghaus", icon: "repeat" });
assert.deepEqual(translateRepeatFlag("ERULE:NAME=CUSTOM;BYDATE=20260325,20260330", "en"), { label: "Repeat", icon: "repeat" });
assert.equal(isStatutoryRepeatFlag("RRULE:FREQ=DAILY;INTERVAL=1;TT_SKIP=HOLIDAY,WEEKEND"), true);
assert.equal(isStatutoryRepeatFlag("RRULE:FREQ=DAILY;INTERVAL=1;TT_SKIP=OFFICIAL_WORKDAY"), true);
assert.equal(isStatutoryRepeatFlag("RRULE:FREQ=DAILY;INTERVAL=1"), false);
assert.equal(isStatutoryRepeatFlag("ERULE:NAME=FORGETTINGCURVE;CYCLE=0"), false);
assert.equal(normalizeRemoteSortOrder(-8647467291534950338), -8647467291534950338);
assert.equal(normalizeRemoteSortOrder("123"), 123);
assert.equal(normalizeRemoteSortOrder("  -5 "), -5);
assert.equal(normalizeRemoteSortOrder(""), undefined);
assert.equal(normalizeRemoteSortOrder(null), undefined);
assert.equal(normalizeRemoteSortOrder(NaN), undefined);
assert.equal(normalizeRemoteSortOrder("abc"), undefined);
assert.equal(isStatutoryRepeatFlag(""), false);
assert.equal(isStatutoryRepeatFlag(null), false);
assert.equal(
    compareProjectGroups(
        { name: "空项目", taskCount: 0 },
        { name: "项目甲", taskCount: 3 },
        ["空项目", "项目甲"]
    ),
    1
);
assert.equal(
    compareProjectGroups(
        { name: "项目乙", taskCount: 2 },
        { name: "项目甲", taskCount: 1 },
        ["项目乙", "项目甲"]
    ),
    -1
);
assert.equal(safeDecode("hello%20world"), "hello world");
assert.equal(formatCompletedTime(new Date("2026-06-26T04:05:06.000Z")).includes("T"), true);
assert.equal(normalizeRemoteCompletedTime("2026-06-26T12:00:00+0800"), "2026-06-26T12:00:00+0800");
assert.equal(normalizeRemoteCompletedTime("not-a-date"), null);
const completedTask = { status: 2, completedTime: null as string | null };
assert.equal(ensureTaskCompletedTime(completedTask, new Date("2026-06-26T04:05:06.000Z")), completedTask.completedTime);
assert.equal(typeof completedTask.completedTime, "string");

// 原生菜单在 DidaFocus 自定义浮层打开时被抬到最高层之上（移动端底部选择框不再被详情盖住）
const fakeBg: any = { classList: { contains: (name: string) => name === "suggestion-bg" }, style: { zIndex: "" } };
const fakeMenuEl: any = { style: { zIndex: "" }, previousElementSibling: fakeBg };
elevateMenuAboveLayers({ dom: fakeMenuEl } as any);
assert.equal(fakeMenuEl.style.zIndex, "");
const layerHandle = layerManager.open({
    kind: "details",
    zIndex: LAYER_Z.details,
    elements: () => [],
    onDismiss: () => { }
});
elevateMenuAboveLayers({ dom: fakeMenuEl } as any);
assert.equal(fakeMenuEl.style.zIndex, String(LAYER_Z.details + 1));
assert.equal(fakeBg.style.zIndex, String(LAYER_Z.details));
layerHandle.dispose();

// 手机端底部导航栏安全边距：可见导航栏按实际顶边计算，隐藏 / 无节点时回退 CSS 变量或 0
const makeClassList = (names: string[]) => ({ contains: (name: string) => names.includes(name) });
const fakeNavbarWindow: any = {
    innerHeight: 852,
    getComputedStyle: (el: any) => el.__style || { getPropertyValue: () => "" }
};
const makeDocument = (navbars: any[], bodyClasses: string[], bodyStyle: Record<string, string> = {}) => ({
    body: { classList: makeClassList(bodyClasses), __style: { getPropertyValue: (name: string) => bodyStyle[name] ?? "" } },
    querySelectorAll: () => navbars,
    defaultView: fakeNavbarWindow
});
assert.equal(getMobileBottomInset(makeDocument([], []) as any), 0);
const visibleNavbar: any = { getBoundingClientRect: () => ({ top: 772, height: 80, width: 316 }) };
visibleNavbar.__style = { display: "flex", visibility: "visible", opacity: "1" };
fakeNavbarWindow.getComputedStyle = (el: any) => el.__style || { getPropertyValue: () => "" };
assert.equal(getMobileBottomInset(makeDocument([visibleNavbar], ["is-mobile", "is-phone", "is-floating-nav"]) as any), 80);
const hiddenNavbar = { __style: { display: "flex", visibility: "visible", opacity: "0" }, getBoundingClientRect: () => ({ top: 772, height: 80, width: 316 }) };
assert.equal(getMobileBottomInset(makeDocument([hiddenNavbar], ["is-mobile", "is-phone"]) as any), 0);
assert.equal(getMobileBottomInset(makeDocument([], ["is-mobile", "is-phone", "is-floating-nav"], {
    "--navbar-height": "44px",
    "--navbar-bottom-offset": "34px"
}) as any), 78);
assert.equal(getMobileBottomInset(makeDocument([], ["is-mobile", "is-phone"], { "--navbar-height": "80px" }) as any), 80);
assert.equal(getMobileBottomInset(makeDocument([], ["is-mobile", "is-phone", "is-tablet"], { "--navbar-height": "80px" }) as any), 0);
assert.equal(getMobileBottomInset(makeDocument([], ["is-mobile", "is-phone", "is-hidden-nav"], { "--navbar-height": "80px" }) as any), 0);


// 可视视口：visualViewport 缩小视为软键盘，导航栏与键盘取较小者作为可用底边
const vpWindow: any = {
    innerWidth: 390,
    innerHeight: 844,
    getComputedStyle: () => ({ getPropertyValue: () => "" })
};
const vpDoc: any = {
    body: { classList: { contains: () => false } },
    querySelectorAll: () => [],
    defaultView: vpWindow
};
let vp = getVisibleViewport(vpDoc, vpWindow);
assert.equal(vp.width, 390);
assert.equal(vp.height, 844);
assert.equal(vp.top, 0);
assert.equal(vp.bottom, 844);
assert.equal(vp.bottomInset, 0);
assert.equal(vp.keyboardInset, 0);
assert.equal(vp.keyboardOpen, false);

vpWindow.visualViewport = { width: 390, height: 500, offsetTop: 0, offsetLeft: 0, scale: 1 };
vp = getVisibleViewport(vpDoc, vpWindow);
assert.equal(vp.height, 500);
assert.equal(vp.bottom, 500);
assert.equal(vp.keyboardInset, 344);
assert.equal(vp.keyboardOpen, true);

// 键盘避让导致页面平移（offsetTop / offsetLeft）：可见区域跟随 visualViewport
vpWindow.visualViewport = { width: 370, height: 500, offsetTop: 120, offsetLeft: 20, scale: 1 };
vp = getVisibleViewport(vpDoc, vpWindow);
assert.equal(vp.top, 120);
assert.equal(vp.bottom, 620);
assert.equal(vp.left, 20);
assert.equal(vp.width, 370);

// iOS 键盘收起后残留 offsetTop：高度恢复时强制归零
vpWindow.visualViewport = { width: 390, height: 844, offsetTop: 120, offsetLeft: 0, scale: 1 };
vp = getVisibleViewport(vpDoc, vpWindow);
assert.equal(vp.top, 0);
assert.equal(vp.height, 844);
assert.equal(vp.keyboardOpen, false);

// 双指缩放（scale > 1.05）不当作软键盘
vpWindow.visualViewport = { width: 195, height: 422, offsetTop: 0, offsetLeft: 0, scale: 2 };
vp = getVisibleViewport(vpDoc, vpWindow);
assert.equal(vp.height, 844);
assert.equal(vp.keyboardOpen, false);

// 导航栏可见且没有键盘：底边让出导航栏；键盘弹出后不与导航栏重复扣减
vpWindow.visualViewport = undefined;
const vpVisibleNavbar: any = { getBoundingClientRect: () => ({ top: 764, height: 80, width: 390 }) };
vpVisibleNavbar.__style = { display: "flex", visibility: "visible", opacity: "1" };
vpWindow.getComputedStyle = (el: any) => el.__style || { getPropertyValue: () => "" };
vpDoc.querySelectorAll = () => [vpVisibleNavbar];
vp = getVisibleViewport(vpDoc, vpWindow);
assert.equal(vp.bottom, 764);
assert.equal(vp.height, 764);
assert.equal(vp.bottomInset, 80);
assert.equal(vp.keyboardOpen, false);
vpWindow.visualViewport = { width: 390, height: 500, offsetTop: 0, offsetLeft: 0, scale: 1 };
vp = getVisibleViewport(vpDoc, vpWindow);
assert.equal(vp.bottom, 500);
assert.equal(vp.height, 500);
assert.equal(vp.bottomInset, 344);
assert.equal(vp.keyboardInset, 344);

// Obsidian 手机端只写 --keyboard-height（layout / visual viewport 都不变），浮层也要让出键盘
const cssKbWindow: any = {
    innerWidth: 390,
    innerHeight: 844,
    getComputedStyle: (el: any) => el.__style || { getPropertyValue: () => "" }
};
const cssKbDoc: any = {
    documentElement: { __style: { getPropertyValue: (name: string) => name === "--keyboard-height" ? "320px" : "" } },
    body: { classList: makeClassList(["is-mobile", "is-phone"]) },
    querySelectorAll: () => [],
    defaultView: cssKbWindow
};
vp = getVisibleViewport(cssKbDoc, cssKbWindow);
assert.equal(vp.height, 524);
assert.equal(vp.bottom, 524);
assert.equal(vp.bottomInset, 320);
assert.equal(vp.keyboardInset, 320);
assert.equal(vp.keyboardOpen, true);

// 计算样式拿不到时退回读 documentElement 内联样式
const inlineKbStyle = { getPropertyValue: (name: string) => name === "--keyboard-height" ? "300px" : "" };
cssKbWindow.getComputedStyle = () => ({ getPropertyValue: () => "" });
cssKbDoc.documentElement = { style: inlineKbStyle };
vp = getVisibleViewport(cssKbDoc, cssKbWindow);
assert.equal(vp.height, 544);
assert.equal(vp.keyboardInset, 300);

// visualViewport 与 --keyboard-height 同时生效时不重复扣减；键盘弹出时也不再扣底部导航栏
cssKbWindow.getComputedStyle = (el: any) => el.__style || { getPropertyValue: () => "" };
cssKbWindow.visualViewport = { width: 390, height: 524, offsetTop: 0, offsetLeft: 0, scale: 1 };
cssKbDoc.documentElement = { __style: { getPropertyValue: (name: string) => name === "--keyboard-height" ? "320px" : "" } };
const kbNavbar: any = { getBoundingClientRect: () => ({ top: 764, height: 80, width: 390 }) };
kbNavbar.__style = { display: "flex", visibility: "visible", opacity: "1" };
cssKbDoc.querySelectorAll = () => [kbNavbar];
vp = getVisibleViewport(cssKbDoc, cssKbWindow);
assert.equal(vp.height, 524);
assert.equal(vp.bottom, 524);
assert.equal(vp.bottomInset, 320);
assert.equal(vp.keyboardInset, 320);

// 聚焦输入框被键盘压住时只滚动浮层内部的可滚动祖先
const scrollContainer: any = {
    scrollTop: 0,
    scrollHeight: 420,
    clientHeight: 200,
    parentElement: null,
    getBoundingClientRect: () => ({ top: 0, bottom: 200, left: 0, right: 300, width: 300, height: 200 })
};
const fakeBody: any = { parentElement: null, getBoundingClientRect: () => ({ top: 0, bottom: 844, left: 0, right: 390, width: 390, height: 844 }) };
scrollContainer.parentElement = fakeBody;
const activeInput: any = {
    tagName: "INPUT",
    isContentEditable: false,
    parentElement: scrollContainer,
    getBoundingClientRect: () => ({ top: 180, bottom: 214, left: 0, right: 200, width: 200, height: 34 })
};
const scrollDoc: any = {
    body: fakeBody,
    activeElement: activeInput,
    defaultView: { getComputedStyle: () => ({ overflowY: "auto" }) }
};
ensureFocusedElementVisible(scrollDoc, {
    layoutWidth: 390,
    layoutHeight: 844,
    left: 0,
    top: 0,
    right: 390,
    bottom: 200,
    width: 390,
    height: 200,
    bottomInset: 644,
    keyboardInset: 644,
    keyboardOpen: true,
    hasVisualViewport: true
}, activeInput);
assert.equal(scrollContainer.scrollTop, 26);

console.log("utils tests passed");

