import { getVersion } from "@tauri-apps/api/app";
import { disable as disableAutostart, enable as enableAutostart, isEnabled as autostartEnabled } from "@tauri-apps/plugin-autostart";
import { register, unregister } from "@tauri-apps/plugin-global-shortcut";
import { AlertTriangle, ChevronLeft, ChevronRight, Coins, Gauge, RefreshCw, ScrollText, Sparkles, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { CostsView } from "./components/CostsView";
import { DockPill } from "./components/DockPill";
import { Onboarding } from "./components/Onboarding";
import { PromptLibrary } from "./components/PromptLibrary";
import { ProviderPeek } from "./components/ProviderPeek";
import { SettingsPanel, SETTINGS_TABS } from "./components/SettingsPanel";
import { UsageCard, UsageCardSkeleton } from "./components/UsageCard";
import { AccountsOverview } from "./components/AccountsOverview";
import { HealthChip } from "./components/HealthChip";
import { SidebarAccounts } from "./components/SidebarAccounts";
import { TooltipLayer } from "./components/TooltipLayer";
import { OpenBotSummary } from "./components/OpenBotSummary";
import { mergeOpenBot, mergeOpenBotActivity, type OpenBotOverview } from "./lib/openbot";
import { summarizeCosts } from "./lib/costs";
import { ProviderDetail } from "./components/ProviderDetail";
import { ProviderTabs } from "./components/ProviderTabs";
import { antigravityAccounts, switchSuggestion } from "./lib/accountsOverview";
import { SwitchHint } from "./components/SwitchHint";
import { useActivity } from "./hooks/useActivity";
import { useCosts } from "./hooks/useCosts";
import { loadDailyCosts } from "./lib/heatmap";
import { useDockWindow } from "./hooks/useDockWindow";
import { useFinishSignal } from "./hooks/useFinishSignal";
import { useNotifications, notify } from "./hooks/useNotifications";
import { useNow } from "./hooks/useNow";
import { usePrompts } from "./hooks/usePrompts";
import { statusFor, useProviderStatus } from "./hooks/useProviderStatus";
import { useProviders } from "./hooks/useProviders";
import { stripNotice, waitKind } from "./lib/finish";
import { formatAge } from "./lib/format";
import { resolveLanguage, setLocale, t, tr } from "./lib/i18n";
import {
  activityForSlot,
  arrangeProviders,
  baseProviderId,
  compactSlots,
  displayWord,
  providerHeadroom,
  quotaTone,
  shownPercent,
  type QuotaTone
} from "./lib/quota";
import { ROBOT_READY } from "./lib/robot-art";
import { GLOBAL_SHORTCUT, GLOBAL_SHORTCUT_LABEL, loadSettings, saveSettings } from "./lib/settings";
import {
  chooseObsidianFolder,
  claudeLogin,
  onClaudeLogin,
  shareWebUserAgent,
  fetchMonitors,
  fetchOpenBotOverview,
  focusDock,
  isTauri,
  onTrayAction,
  quitApp,
  raiseDock,
  rememberForeground,
  returnFocus,
  setDockGlass,
  setDockHits,
  setTrayMenu,
  setTrayTooltip
} from "./lib/tauri";
import type { DockGlassBox } from "./lib/tauri";
import type { MonitorInfo, PanelView, ProviderUsage, Settings, SettingsTab } from "./types";

const QUESTION_HEX = /^#[0-9A-Fa-f]{6}$/;
/** Matches the exit transition of .dock-panel--wide in theme-a.css. */
const PANEL_EXIT_MS = 170;

function questionSoft(hex: string) {
  const value = Number.parseInt(hex.slice(1), 16);
  const red = (value >> 16) & 255;
  const green = (value >> 8) & 255;
  const blue = value & 255;
  return `rgba(${red}, ${green}, ${blue}, .14)`;
}

function applyStoredColor(name: "--question" | "--permission" | "--done", color: string | null) {
  const root = document.documentElement;
  if (color && QUESTION_HEX.test(color)) {
    root.style.setProperty(name, color);
    root.style.setProperty(name + "-soft", questionSoft(color));
  } else {
    root.style.removeProperty(name);
    root.style.removeProperty(name + "-soft");
  }
}

const TONE_RANK: Record<QuotaTone, number> = { empty: 0, good: 1, warning: 2, danger: 3 };

const PANEL_VIEWS: { id: PanelView; label: string; icon: LucideIcon }[] = [
  { id: "usage", label: "Uso", icon: Gauge },
  { id: "costs", label: "Custos", icon: Coins },
  { id: "prompts", label: "Prompts", icon: ScrollText }
];

export default function App() {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [expanded, setExpanded] = useState(() => !settings.onboarded);
  const [showOnboarding, setShowOnboarding] = useState(() => !settings.onboarded);
  const [view, setView] = useState<PanelView>("usage");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("appearance");
  const [focusProvider, setFocusProvider] = useState<string | null>(null);
  /** The provider page open in Usage; null shows the list. */
  const [detailProvider, setDetailProvider] = useState<string | null>(null);
  const [promptFocusKey, setPromptFocusKey] = useState(0);
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const [shortcutError, setShortcutError] = useState<string | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const [peekTop, setPeekTop] = useState(8);
  const [costDays, setCostDays] = useState(7);
  const now = useNow(30000);

  // Strings are read while rendering, so the language is set before any child renders.
  const locale = resolveLanguage(settings.language);
  setLocale(locale);

  const update = useCallback((patch: Partial<Settings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch };
      saveSettings(next);
      return next;
    });
  }, []);

  const { providers, loading, lastUpdatedAt, failed, history, refresh } = useProviders(settings.refreshMinutes);
  const rawActivities = useActivity(expanded);
  // Which slots are OpenBot accounts, what else it runs and what runs in it now:
  // read after each quota refresh and each activity reading.
  const [openBot, setOpenBot] = useState<OpenBotOverview | null>(null);
  useEffect(() => {
    fetchOpenBotOverview()
      // Same answer, same object: no re-render of everything that depends on it.
      .then((next) => setOpenBot((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next)))
      .catch(() => setOpenBot(null));
  }, [providers, rawActivities]);
  const activities = useMemo(() => mergeOpenBotActivity(rawActivities, openBot?.bots), [rawActivities, openBot]);
  const promptState = usePrompts(settings.obsidianPath, expanded);
  const statuses = useProviderStatus();

  const displayProviders = useMemo(() => {
    return providers.map((p) => {
      const alias = settings.providerAliases?.[p.id]?.trim();
      return { ...p, name: alias || tr(p.name) };
    });
    // The locale is a dependency because tr() reads it.
  }, [providers, settings.providerAliases, locale]);

  useNotifications(displayProviders, activities, statuses, settings);
  const costs = useCosts(true, costDays);
  // Today's spend for the pill: one small read every five minutes.
  const todayCosts = useCosts(settings.pillTodayCost, 1);
  // The activity map keeps day totals beyond the logs: the costs view reads the longest range.
  const monthCosts = useCosts(expanded && view === "costs" && costDays < 30, 31);
  const daily = useMemo(() => loadDailyCosts(), [costs.report, monthCosts.report, todayCosts.report]);
  const todayCost = settings.pillTodayCost && todayCosts.report?.entries.length ? summarizeCosts(todayCosts.report.entries, 1).total.cost : null;
  const dock = useDockWindow(settings, expanded);
  // The panel slides in once the native window has its full size; before that the
  // entrance played inside a still-small window and nobody saw it.
  const [panelReady, setPanelReady] = useState(false);
  useEffect(() => {
    if (!expanded) {
      setPanelReady(false);
      return;
    }
    let frame = 0;
    const show = () => {
      frame = window.requestAnimationFrame(() => {
        frame = window.requestAnimationFrame(() => setPanelReady(true));
      });
    };
    if (dock.placedMode === "expanded") show();
    // Never stay invisible if the window does not report back.
    const fallback = window.setTimeout(() => setPanelReady(true), 400);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(fallback);
    };
  }, [expanded, dock.placedMode]);

  const visibleProviders = useMemo(
    // Arranged again after the merge: an OpenBot entry made only from the overview takes its saved place, or stays hidden.
    () => arrangeProviders(mergeOpenBot(arrangeProviders(displayProviders, settings), openBot), settings),
    [displayProviders, settings.providerOrder, settings.hiddenProviders, openBot]
  );
  // The Antigravity account an agent works in is nearly out: point to the one with room.
  const suggestion = useMemo(() => switchSuggestion(antigravityAccounts(visibleProviders), activities), [visibleProviders, activities]);
  const suggestionKey = suggestion ? suggestion.from.id + ">" + suggestion.to.id + ":" + suggestion.pool : "";
  const lastSuggestionRef = useRef("");
  useEffect(() => {
    if (suggestionKey && suggestionKey !== lastSuggestionRef.current && suggestion && settings.notifyLowQuota) {
      const short = (name: string) => name.replace(/^Antigravity\s*·\s*/i, "");
      void notify(
        t("{from} está acabando o {pool}", { from: short(suggestion.from.name), pool: suggestion.pool }),
        t("{to} tem {value}% livre. Abra o dock e clique em Ir para {to}.", { to: short(suggestion.to.name), value: String(suggestion.toRemaining) })
      );
    }
    lastSuggestionRef.current = suggestionKey;
  }, [suggestionKey]);

  const openBotSummary = (provider: ProviderUsage, full = false) =>
    provider.members ? (
      <OpenBotSummary
        provider={provider}
        providers={displayProviders}
        runtimes={openBot?.runtimes ?? []}
        accounts={openBot?.accounts}
        bots={openBot?.bots}
        display={settings.display}
        headline={settings.headline}
        bars={settings.openBotBars}
        full={full}
      />
    ) : undefined;
  const slots = useMemo(
    () => compactSlots(visibleProviders, settings.antigravityGroupMode),
    [visibleProviders, settings.antigravityGroupMode]
  );
  const slotIds = useMemo(() => slots.map((slot) => slot.id), [slots]);
  const finish = useFinishSignal(activities, slotIds);
  const activityFor = (id: string) => activityForSlot(activities, id);

  // Dialogs (native folder picker, confirm) blur the window; they must not close the panel.
  const dialogDepthRef = useRef(0);
  const withDialog = useCallback(async <T,>(run: () => Promise<T> | T): Promise<T> => {
    dialogDepthRef.current += 1;
    try {
      return await run();
    } finally {
      window.setTimeout(() => {
        dialogDepthRef.current -= 1;
      }, 400);
    }
  }, []);

  // Theme ------------------------------------------------------------------
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = settings.theme;
    applyStoredColor("--question", settings.questionColor);
    applyStoredColor("--permission", settings.permissionColor);
    applyStoredColor("--done", settings.doneColor);
  }, [settings.theme, settings.questionColor, settings.permissionColor, settings.doneColor]);

  // Glass reaches the peek, the signal list and the open panel, not only the pill.
  useEffect(() => {
    const root = document.documentElement;
    if (settings.glassEnabled) {
      root.dataset.glass = "on";
      root.style.setProperty("--glass-t", String(Math.min(100, Math.max(0, settings.glassOpacity)) / 100));
    } else {
      delete root.dataset.glass;
      root.style.removeProperty("--glass-t");
    }
  }, [settings.glassEnabled, settings.glassOpacity]);

  useEffect(() => {
    document.documentElement.lang = locale === "en" ? "en" : "pt-BR";
  }, [locale]);

  // One-time reads ---------------------------------------------------------
  useEffect(() => {
    fetchMonitors().then(setMonitors).catch(() => setMonitors([]));
    if (!isTauri()) return;
    void shareWebUserAgent().catch(() => undefined);
    autostartEnabled().then(setAutostart).catch(() => setAutostart(null));
    getVersion().then(setVersion).catch(() => setVersion(null));
  }, []);

  // Panel actions ----------------------------------------------------------
  // True while the panel was opened by the global shortcut: copying then hands focus back.
  const paletteModeRef = useRef(false);

  const openPanel = useCallback(
    (slotId?: string) => {
      paletteModeRef.current = false;
      dock.resetPeek();
      setSettingsOpen(false);
      if (slotId) {
        setView("usage");
        setDetailProvider(baseProviderId(slotId));
      }
      setExpanded(true);
    },
    [dock.resetPeek]
  );

  // The panel leaves with a short slide toward the screen edge, then the window shrinks.
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const expandedNowRef = useRef(expanded);
  expandedNowRef.current = expanded;
  const collapse = useCallback(() => {
    const finish = () => {
      closingRef.current = false;
      setClosing(false);
      setExpanded(false);
      setSettingsOpen(false);
    };
    if (!expandedNowRef.current || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finish();
      return;
    }
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    window.setTimeout(finish, PANEL_EXIT_MS);
  }, []);

  const openSettings = useCallback(
    (tab?: SettingsTab) => {
      dock.resetPeek();
      if (tab) setSettingsTab(tab);
      setSettingsOpen(true);
      setExpanded(true);
    },
    [dock.resetPeek]
  );

  const finishOnboarding = useCallback(() => {
    update({ onboarded: true });
    setShowOnboarding(false);
  }, [update]);

  const chooseFolder = useCallback(async () => {
    const path = await withDialog(() => chooseObsidianFolder());
    if (path) update({ obsidianPath: path });
  }, [update, withDialog]);

  // Keep on top, hide for full-screen apps ---------------------------------
  const hideOnFullscreenRef = useRef(settings.hideOnFullscreen);
  hideOnFullscreenRef.current = settings.hideOnFullscreen;
  useEffect(() => {
    const raise = () => void raiseDock(hideOnFullscreenRef.current).catch(() => undefined);
    const tick = window.setInterval(raise, 2500);
    window.addEventListener("focus", raise);
    document.addEventListener("visibilitychange", raise);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener("focus", raise);
      document.removeEventListener("visibilitychange", raise);
    };
  }, []);

  // Esc and click-outside close the panel ----------------------------------
  const blurStateRef = useRef({ expanded, settingsOpen, showOnboarding, closeOnBlur: settings.closeOnBlur });
  blurStateRef.current = { expanded, settingsOpen, showOnboarding, closeOnBlur: settings.closeOnBlur };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !blurStateRef.current.expanded) return;
      if (blurStateRef.current.showOnboarding) return;
      if (blurStateRef.current.settingsOpen) setSettingsOpen(false);
      else collapse();
    };
    let timer: number | null = null;
    const onBlur = () => {
      const state = blurStateRef.current;
      // Settings stay open on blur: people leave to copy the sessionKey from the browser.
      if (!state.expanded || !state.closeOnBlur || state.settingsOpen || state.showOnboarding) return;
      timer = window.setTimeout(() => {
        if (!document.hasFocus() && dialogDepthRef.current === 0) collapse();
      }, 150);
    };
    document.addEventListener("keydown", onKey);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onBlur);
      if (timer != null) window.clearTimeout(timer);
    };
  }, [collapse]);

  // Global shortcut: prompt palette from anywhere -------------------------
  const paletteRef = useRef<() => void>(() => undefined);
  paletteRef.current = () => {
    if (expanded && view === "prompts" && !settingsOpen && !showOnboarding) {
      collapse();
      return;
    }
    paletteModeRef.current = true;
    dock.resetPeek();
    setSettingsOpen(false);
    setView("prompts");
    setExpanded(true);
    setPromptFocusKey((key) => key + 1);
    void rememberForeground()
      .catch(() => undefined)
      .then(() => focusDock())
      .catch(() => undefined);
  };

  const onPromptCopied = () => {
    if (!paletteModeRef.current && !settings.autoPaste) return;
    paletteModeRef.current = false;
    collapse();
    void returnFocus(settings.autoPaste).catch(() => undefined);
  };

  const onShellEnter = () => {
    dock.onShellEnter();
    // The app under the pointer still has focus here; remember it for paste-back.
    void rememberForeground().catch(() => undefined);
  };

  useEffect(() => {
    if (!isTauri() || !settings.globalShortcut) {
      setShortcutError(null);
      return;
    }
    let registered = false;
    register(GLOBAL_SHORTCUT, (event) => {
      if (event.state === "Pressed") paletteRef.current();
    })
      .then(() => {
        registered = true;
        setShortcutError(null);
      })
      .catch(() =>
        setShortcutError(
          t("Não foi possível registrar {shortcut}. Outro app pode estar usando esse atalho.", { shortcut: t(GLOBAL_SHORTCUT_LABEL) })
        )
      );
    return () => {
      if (registered) void unregister(GLOBAL_SHORTCUT).catch(() => undefined);
    };
  }, [settings.globalShortcut]);

  // Claude sign-in window ----------------------------------------------------
  const reconnectClaude = useCallback(() => {
    claudeLogin().catch(() => openSettings("connections"));
  }, [openSettings]);

  const refreshAfterLoginRef = useRef(refresh);
  refreshAfterLoginRef.current = refresh;
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let alive = true;
    void onClaudeLogin((event) => {
      if (event.status === "connected") void refreshAfterLoginRef.current({ force: true });
    }).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  // Tray -------------------------------------------------------------------
  const trayRef = useRef<(action: string) => void>(() => undefined);
  trayRef.current = (action) => {
    if (action === "refresh") void refresh({ force: true });
    else if (action === "pause") update({ notificationsPausedUntil: Date.now() + 60 * 60 * 1000 });
    else if (action === "resume") update({ notificationsPausedUntil: null });
    else if (action === "settings") openSettings();
    else openPanel();
  };
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let alive = true;
    void onTrayAction((action) => trayRef.current(action)).then((fn) => {
      if (alive) unlisten = fn;
      else fn();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);

  // A timed pause ends on its own; drop it so the tray offers "Pause" again.
  const pausedUntil = settings.notificationsPausedUntil;
  useEffect(() => {
    if (pausedUntil == null) return;
    const left = pausedUntil - Date.now();
    if (left <= 0) {
      update({ notificationsPausedUntil: null });
      return;
    }
    const timer = window.setTimeout(() => update({ notificationsPausedUntil: null }), Math.min(left, 2 ** 31 - 1));
    return () => window.clearTimeout(timer);
  }, [pausedUntil, update]);

  useEffect(() => {
    void setTrayMenu({
      open: t("Abrir painel"),
      refresh: t("Atualizar uso"),
      pause: t("Pausar notificações por 1h"),
      resume: t("Retomar notificações"),
      settings: t("Configurações"),
      quit: t("Encerrar AI Dock"),
      paused: pausedUntil != null
    }).catch(() => undefined);
  }, [locale, pausedUntil]);

  useEffect(() => {
    const parts = visibleProviders
      .map((provider) => {
        const remaining = providerHeadroom(provider, settings.headline);
        if (remaining == null) return null;
        const value = shownPercent(remaining, settings.display, provider.id);
        return provider.name + " " + value + "% " + displayWord(settings.display, provider.id) + (provider.stale ? " (" + t("antigo") + ")" : "");
      })
      .filter(Boolean);
    void setTrayTooltip(parts.length ? "AI Dock · " + parts.join(" · ") : "AI Dock").catch(() => undefined);
  }, [visibleProviders, settings.display, settings.headline, locale]);

  // Autostart --------------------------------------------------------------
  const toggleAutostart = useCallback(async (next: boolean) => {
    try {
      if (next) await enableAutostart();
      else await disableAutostart();
      setAutostart(await autostartEnabled());
    } catch {
      setAutostart(null);
    }
  }, []);

  // Scroll to the provider picked in the dock -----------------------------
  const cardRefs = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    if (!expanded || !focusProvider || settingsOpen || view !== "usage") return;
    const frame = window.requestAnimationFrame(() =>
      cardRefs.current.get(focusProvider)?.scrollIntoView({ block: "start", behavior: "smooth" })
    );
    const clear = window.setTimeout(() => setFocusProvider(null), 1600);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(clear);
    };
  }, [expanded, focusProvider, settingsOpen, view]);

  // Peek placement: centered on the hovered slot, kept inside the window ---
  const stageRef = useRef<HTMLDivElement>(null);
  const peekRef = useRef<HTMLElement>(null);
  const peekProvider = slots.find((slot) => slot.id === dock.peekId) || null;

  useLayoutEffect(() => {
    if (!peekProvider) return;
    const position = () => {
      const slot = stageRef.current?.querySelector<HTMLElement>('[data-slot="' + peekProvider.id + '"]');
      const card = peekRef.current;
      if (!slot || !card) return;
      const rect = slot.getBoundingClientRect();
      const height = card.offsetHeight;
      const max = Math.max(8, window.innerHeight - height - 8);
      setPeekTop(Math.round(Math.min(max, Math.max(8, rect.top + rect.height / 2 - height / 2))));
    };
    position();
    const observer = new ResizeObserver(position);
    if (peekRef.current) observer.observe(peekRef.current);
    window.addEventListener("resize", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
    };
  }, [peekProvider, dock.peekPhase]);

  // Windows hit testing: the spare peek width must not catch clicks. --------
  const hitKeyRef = useRef("");
  const glassKeyRef = useRef("");
  useLayoutEffect(() => {
    if (!isTauri()) return;
    let frame = 0;
    // Real blur sits behind the pill, the signal list, the open card and the open panel.
    // Layout boxes, not getBoundingClientRect: the card animates with a transform.
    const sendGlass = () => {
      const shapes: DockGlassBox[] = [];
      const shape = (el: Element | null) => {
        if (!(el instanceof HTMLElement)) return;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return;
        let x = 0;
        let y = 0;
        for (let node: HTMLElement | null = el; node; node = node.offsetParent as HTMLElement | null) {
          x += node.offsetLeft;
          y += node.offsetTop;
        }
        if (el.offsetWidth < 1 || el.offsetHeight < 1) return;
        const radius = Number.parseFloat(style.borderTopLeftRadius) || 0;
        shapes.push({ x, y, width: el.offsetWidth, height: el.offsetHeight, radius });
      };
      if (settings.glassEnabled && !dock.hidden) {
        if (expanded) {
          shape(document.querySelector(".dock-panel"));
        } else {
          const root = stageRef.current?.closest(".compact-shell");
          root?.querySelectorAll(".dock-pill").forEach(shape);
          // The notice box is placed with a transform, so its layout box is not where it shows.
          const notice = root?.querySelector(".dock-signal-list");
          if (notice instanceof HTMLElement && notice.offsetWidth > 0) {
            const rect = notice.getBoundingClientRect();
            const radius = Number.parseFloat(window.getComputedStyle(notice).borderTopLeftRadius) || 0;
            shapes.push({ x: rect.left, y: rect.top, width: rect.width, height: rect.height, radius });
          }
          shape(root?.querySelector(".peek-wrap--open .provider-peek") ?? null);
        }
      }
      const key = JSON.stringify(shapes);
      if (key === glassKeyRef.current) return;
      glassKeyRef.current = key;
      void setDockGlass(shapes.length > 0, shapes);
    };
    const send = () => {
      sendGlass();
      if (expanded || dock.hidden) {
        if (hitKeyRef.current === "off") return;
        hitKeyRef.current = "off";
        void setDockHits(false, []);
        return;
      }
      const root = stageRef.current?.closest(".compact-shell");
      if (!root) return;
      const boxes: { x: number; y: number; width: number; height: number }[] = [];
      const take = (el: Element) => {
        if (!(el instanceof HTMLElement)) return;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return;
        const rect = el.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1) return;
        boxes.push({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
      };
      root
        .querySelectorAll(".dock-pill, .dock-mascot-stack, .dock-mascot__img, .dock-signals, .dock-signal-list")
        .forEach(take);
      const peek = root.querySelector(".peek-wrap--open");
      if (peek) {
        take(peek);
        const pill = root.querySelector(".dock-pill");
        if (pill) {
          const pillBox = pill.getBoundingClientRect();
          const peekBox = peek.getBoundingClientRect();
          const top = Math.min(pillBox.top, peekBox.top);
          const bottom = Math.max(pillBox.bottom, peekBox.bottom);
          if (peekBox.right < pillBox.left) {
            boxes.push({ x: peekBox.right, y: top, width: pillBox.left - peekBox.right, height: bottom - top });
          } else if (pillBox.right < peekBox.left) {
            boxes.push({ x: pillBox.right, y: top, width: peekBox.left - pillBox.right, height: bottom - top });
          }
        }
      }
      const key = JSON.stringify(boxes);
      if (key === hitKeyRef.current) return;
      hitKeyRef.current = key;
      void setDockHits(true, boxes);
    };
    send();
    const root = stageRef.current?.closest(".compact-shell");
    const resizeObserver = new ResizeObserver(() => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(send);
    });
    const mutationObserver = new MutationObserver(() => {
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(send);
    });
    if (root) {
      resizeObserver.observe(root);
      root
        .querySelectorAll(".dock-pill, .dock-mascot-stack, .dock-mascot__img, .dock-signals, .dock-signal-list, .peek-wrap")
        .forEach((node) => resizeObserver.observe(node));
      mutationObserver.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["class", "style"]
      });
    }
    window.addEventListener("resize", send);
    return () => {
      window.cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", send);
    };
  }, [
    expanded,
    dock.hidden,
    dock.peekPhase,
    dock.overlay,
    dock.pillShift,
    peekTop,
    settings.side,
    settings.mascotEnabled,
    settings.glassEnabled
  ]);

  // Compact dock -----------------------------------------------------------
  if (!expanded) {
    if (dock.hidden) {
      let worst: QuotaTone = "empty";
      for (const slot of slots) {
        const tone = quotaTone(providerHeadroom(slot));
        if (TONE_RANK[tone] > TONE_RANK[worst]) worst = tone;
      }
      let permission = false;
      let question = false;
      let working = false;
      let finished = false;
      for (const slot of slots) {
        const activity = activityFor(slot.id);
        const kind = waitKind(activity);
        if (kind === "permission") permission = true;
        else if (kind === "question") question = true;
        if (activity?.state === "working") working = true;
        if (kind == null && finish.done.has(slot.id)) finished = true;
      }
      const strip = stripNotice({ permission, question, working, done: finished });
      return (
        <main
          className={"compact-shell compact-shell--" + settings.side + " is-hidden"}
          onMouseEnter={onShellEnter}
          aria-label={t("AI Dock oculto. Passe o mouse para mostrar.")}
        >
          <div
            className={"dock-handle dock-handle--" + worst}
            data-activity={strip.activity}
            data-wait={strip.wait ?? undefined}
            data-signal={strip.done ? "done" : undefined}
            style={{ height: Math.round(dock.anchorHeight * 0.45) }}
          />
        </main>
      );
    }

    return (
      <main
        className={
          "compact-shell compact-shell--" +
          settings.side +
          (settings.mascotEnabled ? " compact-shell--mascot" : "")
        }
        style={
          {
            "--pill-shift": dock.pillShift + "px",
            ...(settings.mascotEnabled ? { "--mascot-overlay": dock.overlay.height + "px" } : {})
          } as CSSProperties
        }
        onMouseEnter={onShellEnter}
        onMouseLeave={dock.onShellLeave}
      >
        <div className="compact-stage" ref={stageRef}>
          <DockPill
            pillRef={dock.pillRef}
            slots={slots}
            mode={settings.compactMode}
            showSign={settings.showSign}
            display={settings.display}
            headline={settings.headline}
            antigravityGroupMode={settings.antigravityGroupMode}
            activityIndicator={settings.activityIndicator}
            pulseActiveBar={settings.pulseActiveBar}
            hideBarsNumber={settings.hideBarsNumber}
            activities={activities}
            finished={finish.done}
            statuses={statuses}
            side={settings.side}
            loading={loading}
            mascot={settings.mascotEnabled}
            mascotKind={settings.mascot === "robot" && ROBOT_READY ? "robot" : "cat"}
            glass={settings.glassEnabled}
            glassOpacity={settings.glassOpacity}
            onMascotOverlay={dock.setOverlay}
            onSeen={finish.dismiss}
            todayCost={todayCost}
            onOpenCosts={() => {
              openPanel();
              setDetailProvider(null);
              setView("costs");
            }}
            lockPosition={settings.lockPosition}
            verticalOffset={settings.verticalOffset}
            offsetRange={dock.offsetRange}
            onOffsetChange={(verticalOffset) => setSettings((current) => ({ ...current, verticalOffset }))}
            onOffsetCommit={(verticalOffset) => update({ verticalOffset })}
            onOpen={openPanel}
            onLeaveSlots={dock.closePeek}
            onHoverSlot={(id) => {
              // An old reading gets a quiet refresh while the peek opens.
              if (!lastUpdatedAt || Date.now() - lastUpdatedAt > 60_000) void refresh({ background: true });
              void dock.openPeek(id);
            }}
          />

          {peekProvider ? (
            <div
              className={"peek-wrap peek-wrap--" + dock.peekPhase}
              style={{ top: peekTop }}
              onMouseEnter={dock.clearCloseTimer}
            >
              <ProviderPeek
                ref={peekRef}
                provider={peekProvider}
                activity={activityFor(peekProvider.id)}
                status={statusFor(statuses, baseProviderId(peekProvider.id))}
                updatedAt={lastUpdatedAt}
                display={settings.display}
                now={now}
                onOpen={() => openPanel(peekProvider.id)}
                summary={openBotSummary(peekProvider)}
                switchHint={suggestion && baseProviderId(peekProvider.id) === suggestion.from.id ? <SwitchHint suggestion={suggestion} /> : null}
              />
            </div>
          ) : null}
        </div>
      </main>
    );
  }

  // Expanded panel ---------------------------------------------------------
  const stale = lastUpdatedAt != null && now - lastUpdatedAt > settings.refreshMinutes * 2 * 60000;
  const status = loading
    ? t("Atualizando…")
    : failed
      ? t("Falha ao atualizar")
      : lastUpdatedAt
        ? t("Atualizado {age}", { age: formatAge(lastUpdatedAt, now) })
        : t("Aguardando leitura");
  const detailOpen = detailProvider ? visibleProviders.find((provider) => provider.id === detailProvider) ?? null : null;

  const screenKey = settingsOpen ? "settings-" + settingsTab : detailOpen ? "detail-" + detailOpen.id : view;

  const renderUsageCard = (provider: (typeof visibleProviders)[number]) => (
    <UsageCard
      key={provider.id}
      ref={(node) => {
        if (node) cardRefs.current.set(provider.id, node);
        else cardRefs.current.delete(provider.id);
      }}
      provider={provider}
      activity={activityFor(provider.id)}
      display={settings.display}
      headline={settings.headline}
      history={history}
      historyRange={settings.historyRange}
      summary={openBotSummary(provider)}
      status={statusFor(statuses, provider.id)}
      now={now}
      highlighted={focusProvider === provider.id}
      onConnect={provider.id === "claude" ? reconnectClaude : undefined}
      onOpenDetail={() => setDetailProvider(provider.id)}
      collapsed={settings.collapsedCards.includes(provider.id)}
      onToggleCollapse={() =>
        update({
          collapsedCards: settings.collapsedCards.includes(provider.id)
            ? settings.collapsedCards.filter((id) => id !== provider.id)
            : [...settings.collapsedCards, provider.id]
        })
      }
    />
  );
  const CollapseIcon = settings.side === "right" ? ChevronRight : ChevronLeft;

  return (
    <main className={"app-shell app-shell--" + settings.side}>
      <TooltipLayer />
      <div className={"dock-panel dock-panel--wide" + (panelReady && !closing ? " is-ready" : "") + (closing ? " is-closing" : "")}>
        <aside className="panel-nav" data-tauri-drag-region>
          <div className="brand" data-tauri-drag-region>
            <span className="brand-mark" aria-hidden="true">
              <Sparkles size={16} />
            </span>
            <div data-tauri-drag-region>
              <div className="brand-name">AI Dock</div>
              <div className={"brand-status" + (stale || failed ? " is-stale" : "")} aria-live="polite">
                {stale || failed ? <AlertTriangle size={11} aria-hidden="true" /> : null}
                {status}
              </div>
            </div>
          </div>

          <HealthChip providers={visibleProviders} />

          <nav className="panel-nav__group" aria-label={t("Conteúdo do painel")}>
            {PANEL_VIEWS.map((item) => (
              <button
                type="button"
                key={item.id}
                // With an account page open, the mark sits on the account in "Contas".
                className={"panel-nav__item" + (!settingsOpen && view === item.id && !(item.id === "usage" && detailOpen) ? " is-selected" : "")}
                aria-current={!settingsOpen && view === item.id && !(item.id === "usage" && detailOpen) ? "page" : undefined}
                onClick={() => {
                  setSettingsOpen(false);
                  setDetailProvider(null);
                  setView(item.id);
                  if (item.id === "prompts") setPromptFocusKey((key) => key + 1);
                }}
              >
                <item.icon size={16} aria-hidden="true" />
                <span>{t(item.label)}</span>
                {item.id === "prompts" && promptState.prompts.length ? <small>{promptState.prompts.length}</small> : null}
              </button>
            ))}
          </nav>

          <SidebarAccounts
            providers={visibleProviders}
            selectedId={!settingsOpen && view === "usage" ? detailOpen?.id ?? null : null}
            onSelect={(providerId) => {
              setSettingsOpen(false);
              setView("usage");
              setDetailProvider(providerId);
            }}
          />

          <nav className="panel-nav__group" aria-label={t("Configurações")}>
            <span className="panel-nav__label">{t("Configurações")}</span>
            {SETTINGS_TABS.map((item) => (
              <button
                type="button"
                key={item.id}
                className={"panel-nav__item" + (settingsOpen && settingsTab === item.id ? " is-selected" : "")}
                aria-current={settingsOpen && settingsTab === item.id ? "page" : undefined}
                onClick={() => openSettings(item.id)}
              >
                <item.icon size={16} aria-hidden="true" />
                <span>{t(item.label)}</span>
              </button>
            ))}
          </nav>

          <div className="panel-nav__footer">
            <button
              type="button"
              className={"icon-button" + (loading ? " is-spinning" : "")}
              onClick={() => void refresh({ force: true })}
              aria-label={t("Atualizar uso agora")}
              title={t("Atualizar uso agora")}
            >
              <RefreshCw size={15} />
            </button>
            <button type="button" className="icon-button" onClick={collapse} aria-label={t("Recolher (Esc)")} title={t("Recolher (Esc)")}>
              <CollapseIcon size={17} />
            </button>
          </div>
        </aside>

        <section className="panel-main">
          <header className="panel-main__head" data-tauri-drag-region>
            <h1 data-tauri-drag-region>
              {settingsOpen
                ? t(SETTINGS_TABS.find((item) => item.id === settingsTab)?.label ?? "Configurações")
                : detailOpen
                  ? detailOpen.name
                  : t(PANEL_VIEWS.find((item) => item.id === view)?.label ?? "Uso")}
            </h1>
            <small data-tauri-drag-region>{settingsOpen ? t("Configurações") : status}</small>
          </header>

          {/* A new screen slides in; the key re-mounts it so the entrance plays again. */}
          <div className="panel-screen" key={screenKey}>
          {settingsOpen ? (
            <SettingsPanel
              tab={settingsTab}
              onTab={setSettingsTab}
              settings={settings}
              update={update}
              providers={displayProviders}
              rawProviders={providers}
              openBotPresent={Boolean(openBot?.accounts?.length || openBot?.bots?.length)}
              activities={activities}
              finished={finish.done}
              monitors={monitors}
              autostart={autostart}
              onAutostart={(next) => void toggleAutostart(next)}
              shortcutError={shortcutError}
              version={version}
              onChooseFolder={() => void chooseFolder()}
              onProvidersChanged={() => void refresh({ force: true })}
              onTestNotification={() => void notify("AI Dock", t("As notificações estão funcionando."), true)}
              onReplayOnboarding={() => {
                setSettingsOpen(false);
                setShowOnboarding(true);
              }}
              onQuit={() => void quitApp()}
              withDialog={withDialog}
              hideTabs
              todayCost={todayCost}
            />
          ) : (
            <div className="panel-scroll" role="tabpanel">
              {view === "usage" && detailOpen ? (
                <ProviderDetail
                  provider={detailOpen}
                  providers={visibleProviders}
                  activity={activityFor(detailOpen.id)}
                  activityFor={activityFor}
                  status={statusFor(statuses, detailOpen.id)}
                  display={settings.display}
                  headline={settings.headline}
                  history={history}
                  now={now}
                  onSelect={setDetailProvider}
                  onBack={() => setDetailProvider(null)}
                  summary={openBotSummary(detailOpen, true)}
                />
              ) : view === "usage" ? (
                <div className={"usage-stack usage-stack--cols-" + settings.usageColumns}>
                  {visibleProviders.length > 1 ? (
                    <ProviderTabs
                      providers={visibleProviders}
                      display={settings.display}
                      headline={settings.headline}
                      activityFor={activityFor}
                      onSelect={setDetailProvider}
                    />
                  ) : null}
                  <AccountsOverview accounts={antigravityAccounts(visibleProviders)} onPick={setDetailProvider} suggestion={suggestion} />
                  {visibleProviders.length === 0 && loading ? (
                    [0, 1, 2].map((index) => <UsageCardSkeleton key={index} />)
                  ) : settings.usageColumns === 2 ? (
                    // Alternate cards between two columns: reading order stays row by row,
                    // and each column stacks on its own, so a tall card leaves no gap.
                    <div className="usage-columns">
                      {[0, 1].map((column) => (
                        <div className="usage-columns__col" key={column}>
                          {visibleProviders.filter((_, index) => index % 2 === column).map(renderUsageCard)}
                        </div>
                      ))}
                    </div>
                  ) : (
                    visibleProviders.map(renderUsageCard)
                  )}
                  {visibleProviders.length === 0 && !loading ? (
                    <button type="button" className="empty-state" onClick={() => openSettings("connections")}>
                      <span>{t("Nenhum provider visível")}</span>
                      <small>{t("Escolha quais mostrar em Configurações → Conexões.")}</small>
                    </button>
                  ) : null}
                </div>
              ) : view === "costs" ? (
                <CostsView
                  report={costs.report}
                  loading={costs.loading}
                  days={costDays}
                  onDays={setCostDays}
                  onReload={() => void costs.reload()}
                  daily={daily}
                />
              ) : (
                <PromptLibrary
                  prompts={promptState.prompts}
                  obsidianPath={settings.obsidianPath}
                  scanning={promptState.scanning}
                  error={promptState.error}
                  focusKey={promptFocusKey}
                  onChooseFolder={() => void chooseFolder()}
                  onRescan={() => void promptState.rescan()}
                  onCopied={onPromptCopied}
                />
              )}
            </div>
          )}
          </div>
        </section>

        {showOnboarding ? (
          <Onboarding
            providers={providers}
            loading={loading}
            settings={settings}
            update={update}
            onOpenConnections={() => {
              finishOnboarding();
              openSettings("connections");
              reconnectClaude();
            }}
            onFinish={finishOnboarding}
          />
        ) : null}
      </div>
    </main>
  );
}
