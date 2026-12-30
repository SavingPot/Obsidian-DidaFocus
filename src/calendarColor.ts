import { getHueFromHexColor, normalizeHexColor } from "./colorUtils";
import { findTagCatalogEntry, getTagColorKey, TagColorKey, TagColorLookupEntry } from "./tagColor";

/**
 * 日历视图的任务颜色（按重要度 / 按清单颜色 / 按标签颜色）。
 *
 * 浅色模式走官方日历那种明快但柔和的粉彩：保留色相，亮度抬到同一高位、饱和度封顶，
 * 文字用深色；暗色模式按同一色相压深、降低饱和度并用同色系浅色文字。
 * 图例圆点保留饱和原色。
 */

export type CalendarColorMode = "priority" | "project" | "tag";

export type CalendarPriorityLevel = 5 | 3 | 1 | 0;

export const DEFAULT_CALENDAR_COLOR_MODE: CalendarColorMode = "priority";

/** 清单 / 标签都没有可用颜色时的中性底色。 */
export const CALENDAR_DEFAULT_BACKGROUND = "rgb(228 230 236)";

/** 浅色任务块上的文字色。 */
export const CALENDAR_ON_LIGHT_TEXT = "#191919";

/** 深色任务块上的文字色（无彩色时的兜底）。 */
export const CALENDAR_ON_DARK_TEXT = "#ffffff";

/** 「无标签」任务的默认色相（蓝色，与官方截图里的蓝色一致）。 */
export const CALENDAR_NO_TAG_HUE = 212;

const ACHROMATIC_SATURATION = 0.04;
const PASTEL_LIGHTNESS = 0.85;
const PASTEL_MAX_SATURATION = 1;
const PASTEL_SATURATION_BOOST = 1.25;
const DARK_LIGHTNESS = 0.36;
const DARK_SATURATION_SCALE = 0.55;
const DARK_MAX_SATURATION = 0.42;
const DARK_MIN_SATURATION = 0.2;
const DARK_TEXT_LIGHTNESS = 0.88;
const DARK_TEXT_SATURATION = 0.18;
const NEUTRAL_DARK_BACKGROUND = "rgb(74 77 85)";
const NEUTRAL_DARK_TEXT = "rgb(214 216 221)";

/** 与 styles.css 的 `.dida-tag-color-*` 色相一致，用于没有真实颜色的标签兜底。 */
const TAG_COLOR_HUES: Record<TagColorKey, number> = {
    red: 0,
    orange: 24,
    amber: 42,
    green: 100,
    teal: 168,
    cyan: 192,
    blue: 212,
    indigo: 245,
    purple: 275,
    pink: 330
};

export interface CalendarColorPaint {
    /** 任务底色（浅色模式）。 */
    background: string;
    /** 图例 / 色点用的原色；清单没有设置颜色时为 null。 */
    swatch: string | null;
}

export interface CalendarColorTaskLike {
    tags?: string[] | null;
    priority?: number | null;
}

export interface CalendarTaskColorOptions {
    catalog?: TagColorLookupEntry[] | null;
    getProjectColor?: (task: CalendarColorTaskLike) => string | null | undefined;
}

export function normalizeCalendarColorMode(value: unknown): CalendarColorMode {
    return value === "tag" || value === "project" || value === "priority"
        ? value
        : DEFAULT_CALENDAR_COLOR_MODE;
}

const CALENDAR_PRIORITY_SWATCHES: Record<CalendarPriorityLevel, string> = {
    5: "#e5534b",
    3: "#d9a441",
    1: "#5b8def",
    0: "#9e9e9e"
};

export function getCalendarPriorityLevel(priority: unknown): CalendarPriorityLevel {
    const value = Number(priority || 0);
    if (value >= 5) return 5;
    if (value >= 3) return 3;
    if (value >= 1) return 1;
    return 0;
}

/** 重要度 / 优先级对应的任务底色与图例色点。 */
export function getCalendarPriorityPaint(priority: unknown): CalendarColorPaint {
    return buildColorPaint(CALENDAR_PRIORITY_SWATCHES[getCalendarPriorityLevel(priority)]);
}

function parseHexRgb(hex: string): [number, number, number] | null {
    let body = hex.slice(1);
    if (body.length === 3 || body.length === 4) {
        body = body.slice(0, 3).split("").map((char) => char + char).join("");
    } else {
        body = body.slice(0, 6);
    }
    if (!/^[0-9a-f]{6}$/i.test(body)) return null;
    return [
        parseInt(body.slice(0, 2), 16),
        parseInt(body.slice(2, 4), 16),
        parseInt(body.slice(4, 6), 16)
    ];
}

function rgbToHsl(rgb: [number, number, number]): { h: number; s: number; l: number } {
    const r = rgb[0] / 255;
    const g = rgb[1] / 255;
    const b = rgb[2] / 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const l = (max + min) / 2;
    const delta = max - min;
    if (delta === 0) return { h: 0, s: 0, l };
    const s = delta / (1 - Math.abs(2 * l - 1));
    let h: number;
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
    return { h, s, l };
}

function hslToRgb(hueValue: number, saturation: number, lightness: number): [number, number, number] {
    const hue = ((hueValue % 360) + 360) % 360;
    const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
    const x = chroma * (1 - Math.abs(((hue / 60) % 2) - 1));
    const offset = lightness - chroma / 2;
    let rgb: [number, number, number];
    if (hue < 60) rgb = [chroma, x, 0];
    else if (hue < 120) rgb = [x, chroma, 0];
    else if (hue < 180) rgb = [0, chroma, x];
    else if (hue < 240) rgb = [0, x, chroma];
    else if (hue < 300) rgb = [x, 0, chroma];
    else rgb = [chroma, 0, x];
    return rgb.map((channel) => Math.round((channel + offset) * 255)) as [number, number, number];
}

function rgbString(rgb: [number, number, number]): string {
    return `rgb(${rgb[0]} ${rgb[1]} ${rgb[2]})`;
}

/** 解析本模块可能用到的 CSS 颜色：`#hex`、`rgb(r g b)` / `rgb(r,g,b)`、`hsl(h s% l%)`。 */
function parseCssColor(value: unknown): [number, number, number] | null {
    const raw = typeof value === "string" ? value.trim() : "";
    if (!raw) return null;
    const hex = normalizeHexColor(raw);
    if (hex) return parseHexRgb(hex);
    const rgbMatch = raw.match(/^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i);
    if (rgbMatch) {
        return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
    }
    const hslMatch = raw.match(/^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%[\s,]+([\d.]+)%/i);
    if (hslMatch) {
        return hslToRgb(Number(hslMatch[1]), Number(hslMatch[2]) / 100, Number(hslMatch[3]) / 100);
    }
    return null;
}

interface CalendarTaskPalette {
    background: string;
    text: string;
    darkBackground: string;
    darkText: string;
}

const NEUTRAL_PALETTE: CalendarTaskPalette = {
    background: CALENDAR_DEFAULT_BACKGROUND,
    text: CALENDAR_ON_LIGHT_TEXT,
    darkBackground: NEUTRAL_DARK_BACKGROUND,
    darkText: NEUTRAL_DARK_TEXT
};

/** 按官方粉彩关系，从饱和原色生成浅 / 深两套底色与配套文字色。 */
function getPaletteFromSource(source: unknown): CalendarTaskPalette {
    const rgb = parseCssColor(source);
    if (!rgb) return NEUTRAL_PALETTE;
    const hsl = rgbToHsl(rgb);
    if (hsl.s < ACHROMATIC_SATURATION) return NEUTRAL_PALETTE;
    const lightSaturation = Math.min(hsl.s * PASTEL_SATURATION_BOOST, PASTEL_MAX_SATURATION);
    const darkSaturation = Math.min(
        Math.max(lightSaturation * DARK_SATURATION_SCALE, DARK_MIN_SATURATION),
        DARK_MAX_SATURATION
    );
    const background = rgbString(hslToRgb(hsl.h, lightSaturation, PASTEL_LIGHTNESS));
    const darkBackground = rgbString(hslToRgb(hsl.h, darkSaturation, DARK_LIGHTNESS));
    const darkText = rgbString(hslToRgb(hsl.h, DARK_TEXT_SATURATION, DARK_TEXT_LIGHTNESS));
    return {
        background,
        text: getCalendarTextColor(background),
        darkBackground,
        darkText
    };
}

function buildColorPaint(swatch: string): CalendarColorPaint {
    const palette = getPaletteFromSource(swatch);
    return { background: palette.background, swatch };
}

/** WCAG 相对亮度（sRGB 线性化）。 */
function relativeLuminance(rgb: [number, number, number]): number {
    const linear = (value: number) => {
        const channel = value / 255;
        return channel <= 0.03928 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
}

/** 任务块文字色：按底色亮度自动选择深 / 白。 */
export function getCalendarTextColor(background: unknown): string {
    const rgb = parseCssColor(background);
    if (!rgb) return CALENDAR_ON_LIGHT_TEXT;
    const bg = relativeLuminance(rgb);
    const dark = relativeLuminance([25, 25, 25]);
    const contrastWithDark = (Math.max(bg, dark) + 0.05) / (Math.min(bg, dark) + 0.05);
    const contrastWithLight = (1 + 0.05) / (bg + 0.05);
    return contrastWithLight > contrastWithDark ? CALENDAR_ON_DARK_TEXT : CALENDAR_ON_LIGHT_TEXT;
}

/** 把真实颜色转成粉彩任务底色；非法颜色返回 null，灰色走中性底色。 */
export function getPastelBackgroundColor(value: unknown): string | null {
    const normalized = normalizeHexColor(value);
    if (!normalized) return null;
    const rgb = parseHexRgb(normalized);
    if (!rgb) return null;
    return getPaletteFromSource(normalized).background;
}

/** 清单颜色对应的任务底色与图例色点；没有自定义颜色时回落中性灰且不显示色点。 */
export function getCalendarProjectPaint(color: unknown): CalendarColorPaint {
    const normalized = normalizeHexColor(color);
    const background = normalized ? getPastelBackgroundColor(normalized) : null;
    if (!normalized || !background) {
        return { background: CALENDAR_DEFAULT_BACKGROUND, swatch: null };
    }
    return { background, swatch: normalized };
}

/** 标签颜色对应的任务底色与图例色点；优先真实颜色，缺失时按名称稳定哈希取色相。 */
export function getCalendarTagPaint(tag: unknown, catalog: TagColorLookupEntry[] | null | undefined): CalendarColorPaint {
    const raw = typeof tag === "string" ? tag.trim() : "";
    const normalized = raw.toLowerCase();
    if (!normalized) {
        return buildColorPaint(`hsl(${CALENDAR_NO_TAG_HUE} 65% 55%)`);
    }
    const entries = Array.isArray(catalog) ? catalog : [];
    const entry = findTagCatalogEntry(normalized, entries);
    const hex = normalizeHexColor(entry?.color);
    if (hex) {
        const background = getPastelBackgroundColor(hex);
        if (background) return { background, swatch: hex };
    }
    const hue = getHueFromHexColor(entry?.color) ?? TAG_COLOR_HUES[getTagColorKey(normalized)];
    return buildColorPaint(`hsl(${hue} 65% 55%)`);
}

function resolveCalendarTaskColorPaint(
    task: CalendarColorTaskLike | null | undefined,
    mode: unknown,
    options: CalendarTaskColorOptions
): CalendarColorPaint {
    if (!task) {
        return { background: CALENDAR_DEFAULT_BACKGROUND, swatch: null };
    }
    const normalizedMode = normalizeCalendarColorMode(mode);
    if (normalizedMode === "priority") {
        return getCalendarPriorityPaint(task.priority);
    }
    if (normalizedMode === "tag") {
        const tags = Array.isArray(task.tags) ? task.tags : [];
        const firstTag = tags.find((tag) => typeof tag === "string" && tag.trim().length > 0) || "";
        return getCalendarTagPaint(firstTag, options.catalog);
    }
    const projectColor = options.getProjectColor ? options.getProjectColor(task) : null;
    return getCalendarProjectPaint(projectColor);
}

/** 按颜色显示方式计算任务底色（标签模式取第一个可见标签；无标签用默认蓝色）。 */
export function getCalendarTaskColor(
    task: CalendarColorTaskLike | null | undefined,
    mode: unknown,
    options: CalendarTaskColorOptions = {}
): string {
    return resolveCalendarTaskColorPaint(task, mode, options).background;
}

export interface CalendarTaskPaint {
    /** 浅色任务块底色。 */
    background: string;
    /** 与浅色底配套的文字色。 */
    text: string;
    /** 暗色模式的深色任务块底色。 */
    darkBackground: string;
    /** 与暗色底配套的浅色文字色。 */
    darkText: string;
    /** 图例 / 色点用的原色；无自定义色时为 null。 */
    swatch: string | null;
}

/** 任务块浅 / 深两套底色与配套文字色，供时间块 / 任务 chip 一次性取用。 */
export function getCalendarTaskPaint(
    task: CalendarColorTaskLike | null | undefined,
    mode: unknown,
    options: CalendarTaskColorOptions = {}
): CalendarTaskPaint {
    const { background, swatch } = resolveCalendarTaskColorPaint(task, mode, options);
    const palette = swatch ? getPaletteFromSource(swatch) : NEUTRAL_PALETTE;
    return {
        background,
        text: getCalendarTextColor(background),
        darkBackground: palette.darkBackground,
        darkText: palette.darkText,
        swatch
    };
}
