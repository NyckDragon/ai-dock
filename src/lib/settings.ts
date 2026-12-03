import type { CompactMode, Settings } from "../types";
import { ALERT_LEVELS, ALERT_SOUNDS, clampCustomAlert } from "./alerts";
import { currentPlatform } from "./platform";
import { readJson, readRaw, removeKeys, writeJson } from "./storage";

const STORAGE_SETTINGS = "ai-dock-settings";

// Keys used up to v0.4.1. Read once, then folded into STORAGE_SETTINGS.
const LEGACY = {
  side: "ai-dock-side",
  monitor: "ai-dock-monitor-index",
  obsidian: "ai-dock-obsidian-path",
  compactMode: "ai-dock-compact-mode",
  compactSign: "ai-dock-compact-sign"
};

export const PROVIDER_IDS = ["claude", "codex", "cursor", "grok", "grok-bot", "antigravity", "deepseek"];
export const REFRESH_CHOICES = [1, 2, 5, 10, 15];
const SETTINGS_VERSION = 2;
// macOS already uses ⌥⌘Space (Finder search), ⌃⌥Space (input sources) and ⇧⌘Space (Siri).
const MAC = currentPlatform() === "macos";
export const GLOBAL_SHORTCUT = MAC ? "Control+Alt+Command+Space" : "CommandOrControl+Alt+Space";
export const GLOBAL_SHORTCUT_LABEL = MAC ? "⌃ + ⌥ + ⌘ + Espaço" : "Ctrl + Alt + Espaço";

export const DEFAULT_SETTINGS: Settings = {
  side: "right",
  monitorIndex: 0,
  verticalOffset: 0,
  compactMode: "ring",
  showSign: true,
  display: "native",
  headline: "session",
  theme: "system",
  questionColor: null,
  permissionColor: null,
  doneColor: null,
  mascotEnabled: true,
  mascot: "cat",
  glassEnabled: false,
  glassOpacity: 40,
  autoHide: false,
  closeOnBlur: true,
  hideOnFullscreen: true,
  refreshMinutes: 5,
  globalShortcut: true,
  autoPaste: false,
  notifyLowQuota: true,
  alertLevels: [...ALERT_LEVELS],
  alertCustom: null,
  notifySound: "Default",
  notifyReset: true,
  notifyWaiting: true,
  notifyIncidents: true,
  notifyFailures: true,
  notificationsPausedUntil: null,
  language: "auto",
  historyRange: "24h",
  usageColumns: 2,
  pillTodayCost: true,
  openBotBars: true,
  collapsedCards: [],
  antigravityGroupMode: "bars",
  activityIndicator: "sweep",
  pulseActiveBar: true,
  hideBarsNumber: false,
  lockPosition: false,
  providerAliases: {},
  providerOrder: PROVIDER_IDS,
  hiddenProviders: [],
  obsidianPath: null,
  onboarded: false,
  settingsVersion: SETTINGS_VERSION
};

const COMPACT_MODES: CompactMode[] = ["classic", "percent", "ring", "square", "bars"];

function legacySettings(): Partial<Settings> | null {
  const values = Object.values(LEGACY).map(readRaw);
  if (values.every((value) => value == null)) return null;

  const legacy: Partial<Settings> = { onboarded: true };
  const side = readRaw(LEGACY.side);
  if (side === "left" || side === "right") legacy.side = side;
  const monitor = Number(readRaw(LEGACY.monitor));
  if (Number.isInteger(monitor) && monitor >= 0) legacy.monitorIndex = monitor;
  const obsidian = readRaw(LEGACY.obsidian);
  if (obsidian) legacy.obsidianPath = obsidian;
  const mode = readRaw(LEGACY.compactMode);
  if (mode === "ring-percent") legacy.compactMode = "ring";
  else if (COMPACT_MODES.includes(mode as CompactMode)) legacy.compactMode = mode as CompactMode;
  else legacy.compactMode = "classic";
  if (readRaw(LEGACY.compactSign) === "off") legacy.showSign = false;
  return legacy;
}

function clampGlass(value: unknown) {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.glassOpacity;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function hexOrNull(value: unknown): string | null {
  return typeof value === "string" && /^#[0-9A-Fa-f]{6}$/.test(value) ? value : null;
}

function normalize(value: Partial<Settings>): Settings {
  const merged = { ...DEFAULT_SETTINGS, ...value };
  // v2: Claude shows "% usado" like claude.ai. v0.5.0 only offered remaining/used and
  // defaulted to remaining, so that default moves to the per-product one.
  if ((value.settingsVersion || 1) < 2 && merged.display === "remaining") merged.display = "native";
  merged.settingsVersion = SETTINGS_VERSION;
  const isKnown = (id: string) => PROVIDER_IDS.includes(id) || id.startsWith("antigravity");
  const known = merged.providerOrder.filter(isKnown);
  const groupMode: Settings["antigravityGroupMode"] = ["rings", "bars", "split"].includes(merged.antigravityGroupMode)
    ? merged.antigravityGroupMode
    : DEFAULT_SETTINGS.antigravityGroupMode;

  const indicator = ["sweep", "pulse", "solid", "none"].includes(merged.activityIndicator as any)
    ? merged.activityIndicator
    : (merged as any).animateActivity === false
      ? "none"
      : "sweep";

  return {
    ...merged,
    compactMode: COMPACT_MODES.includes(merged.compactMode) ? merged.compactMode : DEFAULT_SETTINGS.compactMode,
    headline: merged.headline === "limiting" ? "limiting" : "session",
    antigravityGroupMode: groupMode,
    activityIndicator: indicator,
    pulseActiveBar: typeof merged.pulseActiveBar === "boolean" ? merged.pulseActiveBar : true,
    hideBarsNumber: typeof merged.hideBarsNumber === "boolean" ? merged.hideBarsNumber : false,
    lockPosition: typeof merged.lockPosition === "boolean" ? merged.lockPosition : false,
    providerAliases:
      typeof merged.providerAliases === "object" && merged.providerAliases !== null
        ? Object.fromEntries(
            Object.entries(merged.providerAliases)
              .filter(([k, v]) => typeof k === "string" && typeof v === "string" && v.trim().length > 0)
              .map(([k, v]) => [k, v.trim()])
          )
        : {},
    language: ["auto", "pt", "en"].includes(merged.language) ? merged.language : "auto",
    questionColor: hexOrNull(merged.questionColor),
    permissionColor: hexOrNull(merged.permissionColor),
    doneColor: hexOrNull(merged.doneColor),
    mascotEnabled: typeof merged.mascotEnabled === "boolean" ? merged.mascotEnabled : true,
    mascot: merged.mascot === "robot" ? "robot" : "cat",
    glassEnabled: merged.glassEnabled === true,
    glassOpacity: clampGlass(merged.glassOpacity),
    historyRange: ["24h", "7d", "30d"].includes(merged.historyRange) ? merged.historyRange : "24h",
    usageColumns: merged.usageColumns === 1 ? 1 : 2,
    pillTodayCost: merged.pillTodayCost !== false,
    openBotBars: merged.openBotBars !== false,
    collapsedCards: Array.isArray(merged.collapsedCards)
      ? merged.collapsedCards.filter((id: unknown): id is string => typeof id === "string")
      : [],
    alertLevels: Array.isArray(merged.alertLevels)
      ? ALERT_LEVELS.filter((level) => merged.alertLevels.includes(level))
      : [...ALERT_LEVELS],
    alertCustom: clampCustomAlert(merged.alertCustom),
    notifySound: ALERT_SOUNDS.includes(merged.notifySound) ? merged.notifySound : "Default",
    notificationsPausedUntil:
      typeof merged.notificationsPausedUntil === "number" && merged.notificationsPausedUntil > Date.now()
        ? merged.notificationsPausedUntil
        : null,
    verticalOffset: Math.max(-45, Math.min(45, Number(merged.verticalOffset) || 0)),
    refreshMinutes: REFRESH_CHOICES.includes(merged.refreshMinutes) ? merged.refreshMinutes : 5,
    providerOrder: [...known, ...PROVIDER_IDS.filter((id) => !known.includes(id))],
    hiddenProviders: merged.hiddenProviders.filter(isKnown)
  };
}

export function loadSettings(): Settings {
  const stored = readJson<Partial<Settings> | null>(STORAGE_SETTINGS, null);
  if (stored) {
    const settings = normalize(stored);
    if (stored.settingsVersion !== settings.settingsVersion) writeJson(STORAGE_SETTINGS, settings);
    return settings;
  }

  const legacy = legacySettings();
  const settings = normalize(legacy || {});
  if (legacy) {
    writeJson(STORAGE_SETTINGS, settings);
    removeKeys(Object.values(LEGACY));
  }
  return settings;
}

export function saveSettings(settings: Settings) {
  writeJson(STORAGE_SETTINGS, settings);
}
