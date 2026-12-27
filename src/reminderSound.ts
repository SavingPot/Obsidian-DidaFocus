import { App, normalizePath, TFile } from "obsidian";
import { COMPLETION_SOUND_DATA_URI } from "./completion-sound";
import type { DidaFocusSettings } from "./types";

/**
 * 提醒音效：内置铃声（与完成提示音共用 data URI）、两种 Web Audio 即时合成提示音，
 * 以及 vault 里的自定义音频文件。
 *
 * 音量设置是百分比（默认 150%）。为了让 >100% 真正放大，内置 / 自定义音频都尽量走
 * Web Audio 的 GainNode；没有 AudioContext 时才退回 <audio>，此时音量上限是 100%。
 *
 * 所有播放都是 best-effort：浏览器自动播放策略、设备静音、文件缺失都只吞掉异常，
 * 不影响提醒弹窗本身。
 */
const DEFAULT_REMINDER_VOLUME_PERCENT = 150;
/** 循环提醒的重复间隔：比单次提示音略长，避免上一声还没结束就叠上去。 */
const REMINDER_LOOP_INTERVAL_MS = 1600;

let reminderAudioEl: HTMLAudioElement | null = null;
let reminderAudioContext: AudioContext | null = null;
let chimeBuffer: AudioBuffer | null = null;
let chimeBufferPromise: Promise<AudioBuffer | null> | null = null;
const customBufferCache = new Map<string, AudioBuffer>();
let reminderLoopStop: (() => void) | null = null;

function getReminderAudioEl(): HTMLAudioElement | null {
    try {
        if (!reminderAudioEl) {
            reminderAudioEl = new Audio();
            reminderAudioEl.preload = "auto";
            reminderAudioEl.src = COMPLETION_SOUND_DATA_URI;
        }
        return reminderAudioEl;
    } catch (e) {
        return null;
    }
}

function getReminderAudioContext(): AudioContext | null {
    try {
        const AudioContextCtor: typeof AudioContext | undefined = (window as any).AudioContext || (window as any).webkitAudioContext;
        if (!AudioContextCtor) return null;
        if (!reminderAudioContext) reminderAudioContext = new AudioContextCtor();
        return reminderAudioContext;
    } catch (e) {
        return null;
    }
}

/** 音量设置（百分比）→ GainNode 增益；缺省 / 非法值按 150%。 */
export function getReminderSoundGain(settings: DidaFocusSettings | null | undefined): number {
    const raw = Number(settings?.reminderSoundVolume);
    const percent = Number.isFinite(raw) ? raw : DEFAULT_REMINDER_VOLUME_PERCENT;
    return Math.max(0, Math.min(300, percent)) / 100;
}

/** 首次用户手势时解锁 Web Audio，避免提醒到点时浏览器把声音挂起。 */
export function primeReminderSound(): void {
    const context = getReminderAudioContext();
    if (!context) return;
    if (context.state === "suspended") {
        try {
            void context.resume().catch(() => { });
        } catch (e) { }
    }
}

function resolveVaultSoundSrc(app: App, path: string): string | null {
    const trimmed = (path || "").trim();
    if (!trimmed) return null;
    try {
        const file = app.vault.getAbstractFileByPath(normalizePath(trimmed));
        if (file instanceof TFile) return app.vault.getResourcePath(file);
    } catch (e) { }
    return null;
}

function playAudioElement(src: string, gain: number): void {
    try {
        const audio = getReminderAudioEl();
        if (!audio) return;
        if (audio.src !== src) audio.src = src;
        audio.muted = false;
        // <audio> 只能 0–1；>100% 的放大依赖 Web Audio。
        audio.volume = Math.max(0, Math.min(1, gain));
        try {
            audio.currentTime = 0;
        } catch (e) { }
        const started = audio.play();
        if (started && typeof started.catch === "function") started.catch(() => { });
    } catch (e) { }
}

async function loadChimeBuffer(context: AudioContext): Promise<AudioBuffer | null> {
    if (chimeBuffer) return chimeBuffer;
    if (!chimeBufferPromise) {
        chimeBufferPromise = (async () => {
            try {
                const response = await fetch(COMPLETION_SOUND_DATA_URI);
                const data = await response.arrayBuffer();
                return await context.decodeAudioData(data);
            } catch (e) {
                return null;
            }
        })();
    }
    chimeBuffer = await chimeBufferPromise;
    if (!chimeBuffer) chimeBufferPromise = null;
    return chimeBuffer;
}

async function loadCustomBuffer(app: App, context: AudioContext, path: string): Promise<AudioBuffer | null> {
    const trimmed = (path || "").trim();
    if (!trimmed) return null;
    const normalized = normalizePath(trimmed);
    const cached = customBufferCache.get(normalized);
    if (cached) return cached;
    try {
        const file = app.vault.getAbstractFileByPath(normalized);
        if (!(file instanceof TFile)) return null;
        const data = await app.vault.readBinary(file);
        const buffer = await context.decodeAudioData(data.slice(0));
        customBufferCache.set(normalized, buffer);
        return buffer;
    } catch (e) {
        return null;
    }
}

function playBuffer(context: AudioContext, buffer: AudioBuffer, gainValue: number): void {
    try {
        const source = context.createBufferSource();
        source.buffer = buffer;
        const gain = context.createGain();
        gain.gain.value = gainValue;
        source.connect(gain);
        gain.connect(context.destination);
        source.start();
    } catch (e) { }
}

async function playSynthPreset(preset: "beep" | "alarm", gainValue: number): Promise<void> {
    const context = getReminderAudioContext();
    if (!context) return;
    if (context.state === "suspended") {
        try {
            await context.resume();
        } catch (e) {
            return;
        }
    }
    const notes = preset === "beep"
        ? [
            { frequency: 880, start: 0, duration: 0.16, type: "sine" as OscillatorType },
            { frequency: 1174.66, start: 0.18, duration: 0.26, type: "sine" as OscillatorType }
        ]
        : [
            { frequency: 987.77, start: 0, duration: 0.13, type: "triangle" as OscillatorType },
            { frequency: 739.99, start: 0.16, duration: 0.13, type: "triangle" as OscillatorType },
            { frequency: 987.77, start: 0.32, duration: 0.13, type: "triangle" as OscillatorType },
            { frequency: 739.99, start: 0.48, duration: 0.24, type: "triangle" as OscillatorType }
        ];
    const now = context.currentTime + 0.02;
    for (const note of notes) {
        try {
            const oscillator = context.createOscillator();
            const gain = context.createGain();
            oscillator.type = note.type;
            oscillator.frequency.value = note.frequency;
            const startAt = now + note.start;
            const endAt = startAt + note.duration;
            // 单音本身留出余量，再由用户音量放大，避免 300% 时直接削波。
            const peak = Math.min(0.5, 0.09 * gainValue);
            gain.gain.setValueAtTime(0.0001, startAt);
            gain.gain.linearRampToValueAtTime(peak, startAt + 0.015);
            gain.gain.exponentialRampToValueAtTime(0.0001, endAt);
            oscillator.connect(gain);
            gain.connect(context.destination);
            oscillator.start(startAt);
            oscillator.stop(endAt + 0.02);
        } catch (e) { }
    }
}

/** 单次播放（循环模式也以这个为单位反复触发）。 */
function playReminderSoundOnce(app: App, settings: DidaFocusSettings): void {
    const gain = getReminderSoundGain(settings);
    if (gain <= 0) return;
    const preset = settings.reminderSoundPreset || "alarm";
    void (async () => {
        const context = getReminderAudioContext();
        if (!context) {
            // 没有 Web Audio 时退回 <audio>；自定义文件缺失回退默认铃声。
            if (preset === "beep" || preset === "alarm") return;
            const src = preset === "custom" ? resolveVaultSoundSrc(app, settings.reminderSoundPath || "") : null;
            playAudioElement(src || COMPLETION_SOUND_DATA_URI, gain);
            return;
        }
        if (context.state === "suspended") {
            try {
                await context.resume();
            } catch (e) { }
        }
        if (preset === "beep" || preset === "alarm") {
            await playSynthPreset(preset, gain);
            return;
        }
        if (preset === "custom") {
            const custom = await loadCustomBuffer(app, context, settings.reminderSoundPath || "");
            if (custom) {
                playBuffer(context, custom, gain);
                return;
            }
            // 自定义文件缺失时回退到默认提醒音（三连提醒音）。
            await playSynthPreset("alarm", gain);
            return;
        }
        const buffer = await loadChimeBuffer(context);
        if (buffer) playBuffer(context, buffer, gain);
        else playAudioElement(COMPLETION_SOUND_DATA_URI, gain);
    })();
}

export interface ReminderSoundOptions {
    /** true = 循环播放，直到调用返回的 stop()（提醒卡片关闭时）。 */
    loop?: boolean;
}

/** 停止当前循环提醒音（如果正在循环）。 */
export function stopReminderSoundLoop(): void {
    const stop = reminderLoopStop;
    if (!stop) return;
    try {
        stop();
    } catch (e) { }
    // handle 内部会检查并清空 reminderLoopStop；这里兜底，避免异常时残留。
    if (reminderLoopStop === stop) reminderLoopStop = null;
}

/**
 * 播放提醒音效（关闭时直接返回 noop）。
 * 返回的 stop() 会停止本次循环；非循环模式下无需调用。
 */
export function playReminderSound(
    app: App,
    settings: DidaFocusSettings,
    options: ReminderSoundOptions = {}
): () => void {
    if (!settings || settings.reminderSoundEnabled === false) return () => { };
    const gain = getReminderSoundGain(settings);
    if (gain <= 0) return () => { };
    if (!options.loop) {
        playReminderSoundOnce(app, settings);
        return () => { };
    }

    stopReminderSoundLoop();
    let stopped = false;
    let timer: number | null = null;
    const stop = () => {
        stopped = true;
        if (timer !== null) {
            window.clearInterval(timer);
            timer = null;
        }
    };
    const play = () => {
        if (stopped) return;
        playReminderSoundOnce(app, settings);
    };
    play();
    timer = window.setInterval(play, REMINDER_LOOP_INTERVAL_MS);
    // 只让最新的循环音持有停止权：连续来多条提醒时，旧卡片的 stop() 不会误停新声音。
    const handle = () => {
        if (reminderLoopStop !== handle) return;
        reminderLoopStop = null;
        stop();
    };
    reminderLoopStop = handle;
    return handle;
}

export function disposeReminderSound(): void {
    stopReminderSoundLoop();
    try {
        if (reminderAudioEl) {
            reminderAudioEl.pause();
            reminderAudioEl.src = "";
        }
    } catch (e) { }
    reminderAudioEl = null;
    chimeBuffer = null;
    chimeBufferPromise = null;
    customBufferCache.clear();
    try {
        if (reminderAudioContext) void reminderAudioContext.close().catch(() => { });
    } catch (e) { }
    reminderAudioContext = null;
}
