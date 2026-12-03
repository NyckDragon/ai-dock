import { ChevronLeft, ChevronRight, Sparkles } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type Ref } from "react";
import { wrongAccount } from "../lib/accounts";
import { formatPillUsd } from "../lib/costs";
import { waitKind, type WaitKind } from "../lib/finish";
import { t } from "../lib/i18n";
import {
  CAT_BLINK,
  CAT_BREATHE,
  CAT_LOOK,
  CAT_TAIL,
  CAT_TYPING,
  IDLE_MOVE_GAP_MS,
  IDLE_MOVE_MS,
  MASCOT_AWAKE_MS,
  catFigure,
  type IdleMove,
  MASCOT_SRC,
  mascotBang,
  mascotMarkNotices,
  mascotNoticeLine,
  mascotNotices,
  mascotOverlayHeight,
  mascotPose,
  questionCount,
  quotaRenewed,
  quotaTight,
  robotPoseSrc,
  type MascotKind
} from "../lib/mascot";
import { ROBOT_FILES } from "../lib/robot-art";
import type { MascotOverlay } from "../hooks/useDockWindow";
import {
  activityForSlot,
  antigravityPools,
  baseProviderId,
  clampPercent,
  displayWord,
  balanceReading,
  featuredWindow,
  percentLabel,
  providerHeadroom,
  quotaTone,
  shownPercent,
  timeMarkPercent
} from "../lib/quota";
import type {
  ActivityIndicator,
  AntigravityGroupMode,
  CompactMode,
  DockSide,
  HeadlineWindow,
  PercentDisplay,
  ProviderActivity,
  ProviderStatus,
  ProviderUsage
} from "../types";
import { statusFor } from "../hooks/useProviderStatus";
import { ProviderIcon } from "./ProviderIcon";
import { statusText } from "./StatusBadge";

type SlotSignal = { wait: WaitKind | null; done: boolean };
type MascotMark = "question" | "bang";

function assignRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") ref(value);
  else if (ref) (ref as { current: T | null }).current = value;
}

function MascotFigure({
  slots,
  activities,
  finished,
  side,
  kind,
  interactive,
  onOverlay
}: {
  slots: ProviderUsage[];
  activities: ProviderActivity[];
  finished?: ReadonlySet<string>;
  side: DockSide;
  kind: MascotKind;
  interactive: boolean;
  pill: HTMLDivElement | null;
  onOverlay?: (size: MascotOverlay) => Promise<void> | void;
}) {
  const pose = mascotPose(slots, activities, finished);
  const notices = mascotNotices(slots, activities, finished);
  const question = notices.some((notice) => notice.kind === "question");
  const bang = mascotBang(notices);
  const [hover, setHover] = useState<MascotMark | null>(null);
  const [pinned, setPinned] = useState<MascotMark | null>(null);
  const [frame, setFrame] = useState(0);
  const signalsRef = useRef<HTMLSpanElement | null>(null);
  const open = pinned ?? hover;
  const lines = open ? mascotMarkNotices(notices, open) : [];
  const robot = robotPoseSrc(pose, ROBOT_FILES);
  const useRobot = kind === "robot" && robot.src.length > 0;
  const robotWalk = useRobot && pose === "sit" ? robot.frames : [];
  const shownFrame = robotWalk.length ? robotWalk[frame % robotWalk.length] : robot.src;
  // Awake for a while after the last agent stops, then asleep.
  const [awakeUntil, setAwakeUntil] = useState(0);
  const lastPoseRef = useRef(pose);
  useEffect(() => {
    if (lastPoseRef.current !== "sleep" && pose === "sleep") setAwakeUntil(Date.now() + MASCOT_AWAKE_MS);
    lastPoseRef.current = pose;
  }, [pose]);
  const [, wake] = useState(0);
  useEffect(() => {
    const left = awakeUntil - Date.now();
    if (left <= 0) return;
    const timer = window.setTimeout(() => wake((n) => n + 1), left + 50);
    return () => window.clearTimeout(timer);
  }, [awakeUntil]);
  const cat = catFigure(pose, Date.now() < awakeUntil);
  const figure = useRobot ? "robot" : cat === "awake" ? "breathe" : cat;
  const drawWidth = !useRobot && cat === "sleep" ? 76 : 0;

  // The move sheets load ahead, so the first look or wag does not blink empty.
  useEffect(() => {
    for (const src of [CAT_LOOK, CAT_TAIL, CAT_TYPING]) new Image().src = src;
  }, []);

  // While awake, now and then it looks around or wags its tail, then breathes again.
  const [move, setMove] = useState<{ kind: IdleMove; n: number } | null>(null);
  useEffect(() => {
    setMove(null);
    if (figure !== "breathe" || !interactive) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let timer = 0;
    let n = 0;
    const next = () => {
      const [min, max] = IDLE_MOVE_GAP_MS;
      timer = window.setTimeout(() => {
        const kind: IdleMove = Math.random() < 0.5 ? "look" : "tail";
        n += 1;
        setMove({ kind, n });
        timer = window.setTimeout(() => {
          setMove(null);
          next();
        }, IDLE_MOVE_MS[kind]);
      }, min + Math.random() * (max - min));
    };
    next();
    return () => window.clearTimeout(timer);
  }, [figure, interactive]);
  // The cat reacts to the quotas too: a sweat drop when one is nearly used up,
  // a few hops with sparkles when one renews.
  const tight = quotaTight(slots);
  const asked = questionCount(notices);
  const lastRoomRef = useRef<ReadonlyMap<string, number> | null>(null);
  const [cheering, setCheering] = useState(false);
  useEffect(() => {
    const { next, renewed } = quotaRenewed(lastRoomRef.current, slots);
    lastRoomRef.current = next;
    if (!renewed || !interactive) return;
    setCheering(true);
    const timer = window.setTimeout(() => setCheering(false), 3600);
    return () => window.clearTimeout(timer);
  }, [slots, interactive]);

  useEffect(() => {
    if (robotWalk.length < 2) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(() => setFrame((current) => (current + 1) % robotWalk.length), 180);
    return () => window.clearInterval(timer);
  }, [robotWalk.length, robotWalk.join("|")]);

  useEffect(() => {
    if (pinned === "question" && !question) setPinned(null);
    if (pinned === "bang" && !bang) setPinned(null);
  }, [pinned, question, bang]);

  useEffect(() => {
    if (!pinned) return;
    const release = (event: PointerEvent) => {
      if (signalsRef.current?.contains(event.target as Node)) return;
      setPinned(null);
    };
    document.addEventListener("pointerdown", release);
    return () => document.removeEventListener("pointerdown", release);
  }, [pinned]);

  useLayoutEffect(() => {
    if (!interactive) return;
    // The line above the head is already reserved. The mark does not change it.
    void onOverlay?.({ height: mascotOverlayHeight(0), width: drawWidth });
  }, [interactive, onOverlay, drawWidth]);

  const toggle = (mark: MascotMark) => {
    setPinned((current) => (current === mark ? null : mark));
  };

  const signalIdle = !question && !bang;
  return (
    <span className="dock-mascot-stack">
      <span
        className={"dock-signals" + (signalIdle ? " is-idle" : "")}
        ref={signalsRef}
        onMouseLeave={() => setHover(null)}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        {lines.length ? <p className="dock-signal-list">{mascotNoticeLine(lines)}</p> : null}
        <span className="dock-signals__marks">
          <button
            type="button"
            className={"dock-signal dock-signal--question" + (open === "question" ? " is-open" : "") + (question ? "" : " is-idle")}
            data-count={asked > 1 ? asked : undefined}
            aria-label={asked > 1 ? t("{count} perguntas", { count: String(asked) }) : t("Pergunta")}
            aria-expanded={question ? open === "question" : undefined}
            aria-hidden={question ? undefined : true}
            tabIndex={question ? undefined : -1}
            onMouseEnter={() => setHover("question")}
            onClick={() => toggle("question")}
          >
            <PixelBalloon glyph="?" />
          </button>
          <button
            type="button"
            className={"dock-signal dock-signal--bang" + (open === "bang" ? " is-open" : "") + (bang ? "" : " is-idle")}
            style={{ "--signal": bang === "permission" ? "var(--permission)" : "var(--done)" } as CSSProperties}
            aria-label={bang === "permission" ? t("Permissão") : t("Finalização")}
            aria-expanded={bang ? open === "bang" : undefined}
            aria-hidden={bang ? undefined : true}
            tabIndex={bang ? undefined : -1}
            onMouseEnter={() => setHover("bang")}
            onClick={() => toggle("bang")}
          >
            <PixelBalloon glyph="!" />
          </button>
        </span>
      </span>
      <span
        className={"dock-mascot dock-mascot--" + figure + (tight && pose !== "alert" ? " is-tight" : "") + (cheering ? " is-cheering" : "")}
        aria-hidden="true"
      >
        {figure === "sleep" ? (
          <span className="dock-mascot__zzz" aria-hidden="true">
            <i />
            <i />
          </span>
        ) : null}
        {cheering ? (
          <span className="dock-mascot__sparks">
            <i />
            <i />
            <i />
            <i />
          </span>
        ) : null}
        <span className="dock-mascot__motion">
          {figure === "breathe" || figure === "typing" ? (
            <span className={"dock-mascot__clip" + (side === "right" ? " dock-mascot__img--flip" : "")}>
              {figure === "typing" ? (
                <img className="dock-mascot__sheet dock-mascot__sheet--typing" src={CAT_TYPING} alt="" draggable={false} />
              ) : move ? (
                <img
                  key={move.n}
                  className={"dock-mascot__sheet dock-mascot__sheet--" + move.kind}
                  src={move.kind === "look" ? CAT_LOOK : CAT_TAIL}
                  alt=""
                  draggable={false}
                />
              ) : (
                <>
                  <img className="dock-mascot__sheet" src={CAT_BREATHE} alt="" draggable={false} />
                  <img className="dock-mascot__sheet dock-mascot__blink" src={CAT_BLINK} alt="" draggable={false} />
                </>
              )}
            </span>
          ) : (
            <img
              className={"dock-mascot__img" + (side === "right" ? " dock-mascot__img--flip" : "")}
              src={useRobot ? shownFrame : MASCOT_SRC[pose]}
              alt=""
              draggable={false}
            />
          )}
        </span>
      </span>
    </span>
  );
}

/**
 * A speech balloon in pixel art, like the cat: an 11×9 grid of 2px squares
 * (outline, soft fill, a tail toward the cat, the mark itself), so it stays
 * crisp at any position instead of a small font glyph blurring on half pixels.
 */
const BALLOON_OUTLINE: [number, number][] = [
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((x): [number, number] => [x, 0]),
  ...[1, 2, 3, 4, 5].flatMap((y): [number, number][] => [[0, y], [10, y]]),
  ...[1, 4, 5, 6, 7, 8, 9].map((x): [number, number] => [x, 6]),
  [2, 7],
  [3, 7],
  [2, 8]
];
const BALLOON_GLYPHS: Record<"?" | "!", [number, number][]> = {
  "!": [[5, 1], [5, 2], [5, 3], [5, 5]],
  "?": [[4, 1], [5, 1], [6, 1], [3, 2], [7, 2], [6, 3], [5, 3], [5, 5]]
};

function PixelBalloon({ glyph }: { glyph: "?" | "!" }) {
  const cell = (key: string, [x, y]: [number, number], className: string) => (
    <rect key={key + x + "-" + y} className={className} x={x} y={y} width={1} height={1} />
  );
  return (
    <svg className="pixel-balloon" viewBox="0 0 11 9" width="22" height="18" shapeRendering="crispEdges" aria-hidden="true">
      <rect className="pixel-balloon__fill" x={1} y={1} width={9} height={5} />
      <rect className="pixel-balloon__fill" x={2} y={6} width={2} height={1} />
      {BALLOON_OUTLINE.map((point) => cell("o", point, "pixel-balloon__line"))}
      {BALLOON_GLYPHS[glyph].map((point) => cell("g", point, "pixel-balloon__mark"))}
    </svg>
  );
}

function SlotIcon({
  providerId,
  size,
  signal
}: {
  providerId: string;
  size: number;
  signal: SlotSignal;
}) {
  const wait = signal.wait;
  const done = !wait && signal.done;
  return (
    <span
      className="slot-icon"
      data-activity={wait ? "waiting" : undefined}
      data-wait={wait ?? undefined}
      data-signal={done ? "done" : undefined}
    >
      <ProviderIcon providerId={providerId} size={size} />
    </span>
  );
}

type SlotProps = {
  provider: ProviderUsage;
  mode: CompactMode;
  showSign: boolean;
  display: PercentDisplay;
  headline: HeadlineWindow;
  antigravityGroupMode?: AntigravityGroupMode;
  activityIndicator?: ActivityIndicator;
  pulseActiveBar?: boolean;
  hideBarsNumber?: boolean;
  animateActivity?: boolean;
  activity?: ProviderActivity;
  finished?: boolean;
  status?: ProviderStatus;
  interactive: boolean;
  onHover?: (slotId: string) => void;
  onOpen?: (slotId: string) => void;
};

function slotLabel(
  provider: ProviderUsage,
  remaining: number | null,
  display: PercentDisplay,
  activity?: ProviderActivity,
  status?: ProviderStatus
) {
  const isUnified =
    provider.id.startsWith("antigravity") &&
    provider.windows.some((w) => w.id.startsWith("gemini")) &&
    provider.windows.some((w) => w.id.startsWith("claude-gpt") || w.id.startsWith("third-party"));

  const balance = balanceReading(provider);
  let quota: string;
  if (isUnified) {
    const pools = antigravityPools(provider);
    quota = pools.map((p) => `${p.name}: ${p.remainingPercent}%`).join(", ");
  } else if (balance) {
    quota = balance;
  } else {
    quota =
      remaining == null
        ? provider.connected
          ? t("sem dados de quota")
          : t("não conectado")
        : shownPercent(remaining, display, provider.id) + "% " + displayWord(display, provider.id);
  }
  const state =
    activity?.state === "waiting" ? ", " + t("esperando você") : activity?.state === "working" ? ", " + t("trabalhando") : "";
  const stale = provider.stale && remaining != null ? " (" + t("última leitura, não atualizou") + ")" : "";
  const incident = status ? " · " + statusText(status) : "";
  const account = wrongAccount(provider) ? " · " + t("logada em outra conta") : "";
  return provider.name + ": " + quota + stale + state + incident + account;
}

/** One quota mark lights with the warning. Several families light only the named pool. */
function familyPoolLit(activePools: string[], poolId: string, waiting: boolean, familyCount: number) {
  if (waiting && familyCount > 1) return activePools.includes(poolId);
  return activePools.length === 0 || activePools.includes(poolId);
}

function ConcentricRingsGauge({
  provider,
  display,
  headline,
  activityState,
  activityIndicator,
  pulseActiveBar,
  activePools,
  signal
}: {
  provider: ProviderUsage;
  display: PercentDisplay;
  headline: HeadlineWindow;
  activityState: string;
  activityIndicator?: ActivityIndicator;
  pulseActiveBar?: boolean;
  /** Pools with a running conversation; empty when the pool is unknown, so every pool lights. */
  activePools: string[];
  signal: SlotSignal;
}) {
  const pools = antigravityPools(provider, headline, display);
  const remaining = providerHeadroom(provider, headline);
  const tone = quotaTone(remaining);

  const count = pools.length;
  const radii = count >= 3 ? [17.0, 13.5, 10.0] : count === 2 ? [16.8, 12.0] : [15];
  const strokeWidth = count >= 3 ? 2.2 : count === 2 ? 2.5 : 2.8;
  const iconSize = count >= 3 ? 11 : 12;

  return (
    <span
      className={"gauge gauge--circle gauge--concentric gauge--" + tone}
      data-activity={activityState}
      data-activity-indicator={activityIndicator}
      data-pulse-bar={pulseActiveBar === false ? "false" : undefined}
    >
      <svg
        viewBox="0 0 38 38"
        className="gauge__concentric-svg"
        width={38}
        height={38}
        aria-hidden="true"
      >
        {pools.map((pool, idx) => {
          const r = radii[idx] ?? 15;
          const c = 2 * Math.PI * r;
          const pct = clampPercent(pool.remainingPercent);
          const offset = c * (1 - pct / 100);
          const noticed = signal.wait != null || signal.done;
          const poolLit = familyPoolLit(activePools, pool.id, signal.wait != null, count);
          const isRingActive = !noticed && activityState === "working" && activityIndicator !== "none" && poolLit;
          const isSignalRing = noticed && poolLit;

          return (
            <g key={pool.id}>
              <circle
                cx={19}
                cy={19}
                r={r}
                fill="none"
                stroke={pool.trackColor || "var(--track)"}
                strokeWidth={strokeWidth}
              />
              {(pct > 0 || isSignalRing) && (
                <circle
                  cx={19}
                  cy={19}
                  r={r}
                  fill="none"
                  stroke={isRingActive ? "#ffffff" : pool.color}
                  strokeWidth={strokeWidth}
                  strokeDasharray={c}
                  // As a style (not an attribute) so a new value glides instead of jumping.
                  style={{ strokeDashoffset: c * (1 - Math.max(pct, isSignalRing ? 12 : 0) / 100), "--ring-c": c } as CSSProperties}
                  strokeLinecap="round"
                  transform="rotate(-90 19 19)"
                  className={
                    isRingActive ? "gauge__concentric-ring--active" : isSignalRing ? "gauge__concentric-ring--signal" : undefined
                  }
                />
              )}
            </g>
          );
        })}
      </svg>
      <span className="gauge__face gauge__face--concentric">
        <SlotIcon providerId={provider.id} size={iconSize} signal={signal} />
      </span>
    </span>
  );
}

function HorizontalBarsGauge({
  provider,
  display,
  headline,
  activityState,
  activityIndicator,
  pulseActiveBar,
  activePools,
  signal
}: {
  provider: ProviderUsage;
  display: PercentDisplay;
  headline: HeadlineWindow;
  activityState: string;
  activityIndicator?: ActivityIndicator;
  pulseActiveBar?: boolean;
  /** Pools with a running conversation; empty when the pool is unknown, so every pool lights. */
  activePools: string[];
  signal: SlotSignal;
}) {
  const pools = antigravityPools(provider, headline, display);
  const remaining = providerHeadroom(provider, headline);
  const tone = quotaTone(remaining);

  const bars =
    pools.length > 0
      ? pools.map((p) => ({
          id: p.id,
          name: p.name,
          pct: clampPercent(p.remainingPercent),
          color: p.color
        }))
      : remaining != null
        ? [
            {
              id: provider.id,
              name: provider.name,
              pct: shownPercent(remaining, display, provider.id),
              color:
                tone === "good"
                  ? "var(--good)"
                  : tone === "warning"
                    ? "var(--warning)"
                    : tone === "danger"
                      ? "var(--danger)"
                      : "var(--text-3)"
            }
          ]
        : [];

  return (
    <div
      className={"gauge-bars gauge-bars--" + tone}
      data-activity={activityState}
      data-activity-indicator={activityIndicator}
      data-pulse-bar={pulseActiveBar === false ? "false" : undefined}
    >
      <span className="gauge-bars__icon">
        <SlotIcon providerId={provider.id} size={16} signal={signal} />
      </span>
      <div className="gauge-bars__stack" aria-hidden="true">
        {bars.length > 0 ? (
          bars.map((bar) => {
            const noticed = signal.wait != null || signal.done;
            const poolLit = familyPoolLit(activePools, bar.id, signal.wait != null, bars.length);
            const isBarActive = !noticed && activityState === "working" && activityIndicator !== "none" && poolLit;
            const isSignalBar = noticed && poolLit;

            return (
              <div
                key={bar.id}
                className={"gauge-bars__track" + (isBarActive ? " gauge-bars__track--active" : "")}
              >
                <div
                  className={
                    "gauge-bars__fill" +
                    (isBarActive ? " gauge-bars__fill--active" : "") +
                    (isSignalBar ? " gauge-bars__fill--signal" : "")
                  }
                  style={{
                    width: `${bar.pct}%`,
                    backgroundColor: isBarActive ? "#ffffff" : bar.color
                  }}
                />
              </div>
            );
          })
        ) : (
          <div className="gauge-bars__track">
            <div className="gauge-bars__fill" style={{ width: "0%", backgroundColor: "var(--text-3)" }} />
          </div>
        )}
      </div>
    </div>
  );
}

function PillSlot({
  provider,
  mode,
  showSign,
  display,
  headline,
  antigravityGroupMode = "bars",
  activityIndicator = "sweep",
  pulseActiveBar = true,
  hideBarsNumber = false,
  animateActivity,
  activity,
  finished = false,
  status,
  interactive,
  onHover,
  onOpen
}: SlotProps) {
  const remaining = providerHeadroom(provider, headline);
  const effectiveIndicator = animateActivity === false ? "none" : (activityIndicator || "sweep");
  const isWorking = activity?.state === "working" && effectiveIndicator !== "none";
  const isWaiting = activity?.state === "waiting";
  const signal: SlotSignal = { wait: isWaiting ? waitKind(activity) : null, done: finished };
  const activityState = isWaiting ? "waiting" : isWorking ? "working" : "idle";
  const activePools = (activity?.sessions ?? []).flatMap((session) => (session.pool ? [session.pool] : []));
  // The first session is the conversation writing now; its pool sets the number shown.
  const activeModel = activePools[0];

  const isUnifiedAntigravity =
    provider.id.startsWith("antigravity") &&
    provider.windows.some((w) => w.id.startsWith("gemini")) &&
    provider.windows.some((w) => w.id.startsWith("claude-gpt") || w.id.startsWith("third-party"));

  const activeModelHeadroom = (() => {
    if (!activeModel || activityState !== "working" || !isUnifiedAntigravity) return null;
    const matching = provider.windows.filter((w) =>
      activeModel === "argon"
        ? w.id.startsWith("argon")
        : activeModel === "gemini"
          ? w.id.startsWith("gemini")
          : activeModel === "claude-gpt"
            ? w.id.startsWith("claude-gpt") || w.id.startsWith("third-party")
            : w.id.startsWith(activeModel)
    );
    if (matching.length === 0) return null;
    if (headline === "session") {
      const session = matching.find((w) => /session|5h/i.test(w.id));
      if (session) return session.remainingPercent;
    }
    return matching.reduce((min, w) => (w.remainingPercent < min ? w.remainingPercent : min), 100);
  })();

  const effectiveRemaining = activeModelHeadroom ?? remaining;
  const featured = featuredWindow(provider, headline);
  const timeMark = featured && !provider.stale ? timeMarkPercent(featured, display, provider.id) : null;
  const tone = quotaTone(effectiveRemaining);
  const label = percentLabel(effectiveRemaining, display, provider.id, showSign);
  const aria = slotLabel(provider, effectiveRemaining, display, activity, status);
  const incident = wrongAccount(provider) ? (
    <i className="slot-incident slot-incident--account" aria-hidden="true" />
  ) : status ? (
    <i className={"slot-incident slot-incident--" + status.level} aria-hidden="true" />
  ) : null;
  const degrees = effectiveRemaining == null ? 0 : shownPercent(effectiveRemaining, display, provider.id) * 3.6;

  let body;
  if (mode === "classic") {
    body = (
      <span
        className="slot-tile"
        data-activity={activityState}
        data-activity-indicator={effectiveIndicator}
      >
        <SlotIcon providerId={provider.id} size={17} signal={signal} />
        <i className={"slot-dot slot-dot--" + tone} />
      </span>
    );
  } else if (mode === "percent") {
    body = (
      <>
        <SlotIcon providerId={provider.id} size={15} signal={signal} />
        <span
          className={"slot-chip slot-chip--" + tone}
          data-activity={activityState}
          data-activity-indicator={effectiveIndicator}
        >
          {label}
        </span>
      </>
    );
  } else if (mode === "bars" || (isUnifiedAntigravity && antigravityGroupMode === "bars")) {
    body = (
      <>
        <HorizontalBarsGauge
          provider={provider}
          display={display}
          headline={headline}
          activityState={activityState}
          activityIndicator={effectiveIndicator}
          pulseActiveBar={pulseActiveBar}
          activePools={activePools}
          signal={signal}
        />
        {!hideBarsNumber ? <span className="slot-value">{label}</span> : null}
      </>
    );
  } else if (mode === "ring" && isUnifiedAntigravity) {
    body = (
      <>
        <ConcentricRingsGauge
          provider={provider}
          display={display}
          headline={headline}
          activityState={activityState}
          activityIndicator={effectiveIndicator}
          pulseActiveBar={pulseActiveBar}
          activePools={activePools}
          signal={signal}
        />
        <span className="slot-value">{label}</span>
      </>
    );
  } else {
    body = (
      <>
        <span
          className={"gauge gauge--" + tone + (mode === "ring" ? " gauge--circle" : "")}
          data-activity={activityState}
          data-activity-indicator={effectiveIndicator}
          style={{ "--ring-value": degrees + "deg" } as CSSProperties}
        >
          <span className="gauge__face">
            <SlotIcon providerId={provider.id} size={mode === "ring" ? 16 : 14} signal={signal} />
          </span>
          {mode === "ring" && timeMark != null ? (
            <i className="gauge__tick" style={{ "--tick-angle": timeMark * 3.6 + "deg" } as CSSProperties} aria-hidden="true" />
          ) : null}
        </span>
        <span className="slot-value">{label}</span>
      </>
    );
  }

  if (!interactive) {
    return (
      <span
        className={"pill-slot pill-slot--" + mode}
        data-activity={activityState}
        data-activity-indicator={effectiveIndicator}
        data-wait={signal.wait ?? undefined}
        data-signal={!signal.wait && signal.done ? "done" : undefined}
        data-pulse-bar={pulseActiveBar === false ? "false" : undefined}
      >
        {body}
        {incident}
      </span>
    );
  }

  return (
    <button
      type="button"
      className={"pill-slot pill-slot--" + mode}
      data-slot={provider.id}
      data-stale={provider.stale ? "true" : undefined}
      data-activity={activityState}
      data-activity-indicator={effectiveIndicator}
      data-wait={signal.wait ?? undefined}
      data-signal={!signal.wait && signal.done ? "done" : undefined}
      data-pulse-bar={pulseActiveBar === false ? "false" : undefined}
      aria-label={aria}
      onMouseEnter={() => onHover?.(provider.id)}
      onFocus={() => onHover?.(provider.id)}
      onClick={(event) => {
        event.stopPropagation();
        onOpen?.(provider.id);
      }}
    >
      {body}
      {incident}
    </button>
  );
}

export function DockPill({
  slots,
  mode,
  showSign,
  display,
  headline,
  antigravityGroupMode = "bars",
  activityIndicator = "sweep",
  pulseActiveBar = true,
  hideBarsNumber = false,
  animateActivity,
  activities,
  finished,
  statuses = [],
  side,
  loading,
  mascot = true,
  mascotKind = "cat",
  glass = false,
  glassOpacity = 40,
  interactive = true,
  lockPosition = false,
  verticalOffset = 0,
  offsetRange,
  onOffsetChange,
  onOffsetCommit,
  pillRef,
  onOpen,
  onHoverSlot,
  onLeaveSlots,
  onMascotOverlay,
  onSeen,
  todayCost = null,
  onOpenCosts
}: {
  slots: ProviderUsage[];
  mode: CompactMode;
  showSign: boolean;
  display: PercentDisplay;
  headline: HeadlineWindow;
  antigravityGroupMode?: AntigravityGroupMode;
  activityIndicator?: ActivityIndicator;
  pulseActiveBar?: boolean;
  hideBarsNumber?: boolean;
  animateActivity?: boolean;
  activities: ProviderActivity[];
  finished?: ReadonlySet<string>;
  statuses?: ProviderStatus[];
  side: DockSide;
  loading: boolean;
  mascot?: boolean;
  mascotKind?: MascotKind;
  glass?: boolean;
  glassOpacity?: number;
  /** Today's estimated spend, shown under the brand. Null hides it. */
  todayCost?: number | null;
  onOpenCosts?: () => void;
  interactive?: boolean;
  lockPosition?: boolean;
  verticalOffset?: number;
  /** Where dock.rs says the pill meets the top and bottom edges. Dragging past them does nothing. */
  offsetRange?: { min: number; max: number };
  onOffsetChange?: (offset: number) => void;
  onOffsetCommit?: (offset: number) => void;
  pillRef?: Ref<HTMLDivElement>;
  onOpen?: (slotId?: string) => void;
  onHoverSlot?: (slotId: string) => void;
  /** The pointer left the provider slots for another part of the pill (brand, today, mascot, arrow). */
  onLeaveSlots?: () => void;
  onMascotOverlay?: (size: MascotOverlay) => Promise<void> | void;
  onSeen?: () => void;
}) {
  const [pillNode, setPillNode] = useState<HTMLDivElement | null>(null);
  const setPill = useCallback(
    (node: HTMLDivElement | null) => {
      setPillNode((current) => (current === node ? current : node));
      assignRef(pillRef, node);
    },
    [pillRef]
  );
  const isDraggingRef = useRef(false);
  const draggedGestureRef = useRef(false);
  /** The pointer pressed on the pill; captured only once it moves far enough to be a drag. */
  const pressedPointerRef = useRef<number | null>(null);
  const dragOriginRef = useRef({ x: 0, y: 0 });
  const dragStartOffsetRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const pendingOffsetRef = useRef<number | null>(null);
  const [dragging, setDragging] = useState(false);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!interactive || lockPosition) return;
    if (event.button !== 0) return;
    dragOriginRef.current = { x: event.screenX, y: event.screenY };
    dragStartOffsetRef.current = verticalOffset;
    isDraggingRef.current = false;
    draggedGestureRef.current = false;
    pendingOffsetRef.current = null;
    // No capture yet: a capture now would send the click to the pill itself, so
    // "Hoje" and the provider rings would open the panel instead of their page.
    pressedPointerRef.current = event.pointerId;
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (pressedPointerRef.current !== event.pointerId) return;
    // Released outside the pill before the drag began: this move is not a drag.
    if ((event.buttons & 1) === 0 && !isDraggingRef.current) {
      pressedPointerRef.current = null;
      return;
    }
    const dx = event.screenX - dragOriginRef.current.x;
    const dy = event.screenY - dragOriginRef.current.y;
    if (!isDraggingRef.current && Math.hypot(dx, dy) > 6) {
      isDraggingRef.current = true;
      draggedGestureRef.current = true;
      setDragging(true);
      // From here the drag follows the pointer even past the pill's edge.
      event.currentTarget.setPointerCapture(event.pointerId);
    }
    if (isDraggingRef.current) {
      const screenH = window.screen.height || 1080;
      const min = Math.max(-45, Math.min(offsetRange?.min ?? -45, 45));
      const max = Math.max(min, Math.min(offsetRange?.max ?? 45, 45));
      const wanted = dragStartOffsetRef.current + (dy / screenH) * 100;
      const clamped = Math.max(min, Math.min(max, wanted));
      if (clamped !== wanted) {
        // Against an edge: start counting again from here, so the way back moves at once.
        dragStartOffsetRef.current = clamped;
        dragOriginRef.current = { x: dragOriginRef.current.x, y: event.screenY };
      }
      // Tenths of a percent: a whole percent is about 11px and the drag felt stepped.
      const nextOffset = Math.round(clamped * 10) / 10;
      pendingOffsetRef.current = nextOffset;
      if (rafRef.current == null) {
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = null;
          if (pendingOffsetRef.current != null) {
            onOffsetChange?.(pendingOffsetRef.current);
          }
        });
      }
    }
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    pressedPointerRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (rafRef.current != null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const dragged = isDraggingRef.current;
    isDraggingRef.current = false;
    setDragging(false);
    if (!dragged) return;
    event.stopPropagation();
    if (pendingOffsetRef.current != null) {
      onOffsetChange?.(pendingOffsetRef.current);
      onOffsetCommit?.(pendingOffsetRef.current);
      pendingOffsetRef.current = null;
    }
  };

  const activityFor = (slotId: string) => activityForSlot(activities, slotId);
  const Chevron = side === "right" ? ChevronLeft : ChevronRight;
  const signalCount = mascot ? mascotNotices(slots, activities, finished).length : 0;

  return (
    <div
      ref={setPill}
      className={
        "dock-pill dock-pill--" +
        mode +
        " dock-pill--" +
        side +
        (mascot ? " dock-pill--mascot" : "") +
        (signalCount ? " dock-pill--signals" : "") +
        (glass ? " dock-pill--glass" : "") +
        (interactive ? "" : " dock-pill--preview") +
        (!lockPosition && interactive ? " dock-pill--draggable" : "") +
        (dragging ? " dock-pill--dragging" : "")
      }
      role={interactive ? "group" : undefined}
      aria-label={interactive ? "AI Dock" : undefined}
      aria-hidden={interactive ? undefined : true}
      style={glass ? ({ "--glass-t": Math.min(100, Math.max(0, glassOpacity)) / 100 } as CSSProperties) : undefined}
      onClickCapture={(event) => {
        if (!draggedGestureRef.current) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onMouseEnter={(event) => {
        const target = event.target;
        if (target instanceof Element && target.closest(".dock-signals")) return;
        onSeen?.();
      }}
      onMouseOver={(event) => {
        // Reaching the brand, today's spend, the arrow or the mascot closes the provider
        // card. The pill's edge does not: the pointer crosses it on the way to the card.
        const target = event.target;
        if (target instanceof Element && target.closest(".dock-pill__brand, .dock-pill__today, .dock-pill__chevron, .dock-mascot-stack")) {
          onLeaveSlots?.();
        }
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onClick={interactive ? () => {
        if (draggedGestureRef.current) return;
        onOpen?.();
      } : undefined}
    >
      {mascot ? (
        <MascotFigure
          slots={slots}
          activities={activities}
          finished={finished}
          side={side}
          kind={mascotKind}
          interactive={interactive}
          pill={pillNode}
          onOverlay={onMascotOverlay}
        />
      ) : null}
      {interactive ? (
        <button
          type="button"
          className="dock-pill__brand"
          aria-label={t("Abrir painel do AI Dock")}
          onClick={(event) => {
            event.stopPropagation();
            if (draggedGestureRef.current) return;
            onOpen?.();
          }}
        >
          <Sparkles size={16} />
          <span className="dock-word">AI</span>
        </button>
      ) : (
        <span className="dock-pill__brand">
          <Sparkles size={16} />
          <span className="dock-word">AI</span>
        </span>
      )}

      {todayCost != null ? (
        interactive ? (
          <button
            type="button"
            className="dock-pill__today"
            aria-label={t("Gasto estimado de hoje: {value}. Abrir custos", { value: formatPillUsd(todayCost) })}
            onClick={(event) => {
              event.stopPropagation();
              if (draggedGestureRef.current) return;
              onOpenCosts?.();
            }}
          >
            <small>{t("Hoje")}</small>
            <strong>{formatPillUsd(todayCost)}</strong>
          </button>
        ) : (
          <span className="dock-pill__today">
            <small>{t("Hoje")}</small>
            <strong>{formatPillUsd(todayCost)}</strong>
          </span>
        )
      ) : null}

      <div className="dock-pill__slots">
        {slots.length === 0 && loading
          ? [0, 1, 2, 3].map((index) => <span key={index} className="pill-slot pill-slot--skeleton" aria-hidden="true" />)
          : slots.map((provider) => (
              <PillSlot
                key={provider.id}
                provider={provider}
                mode={mode}
                showSign={showSign}
                display={display}
                headline={headline}
                antigravityGroupMode={antigravityGroupMode}
                activityIndicator={activityIndicator}
                pulseActiveBar={pulseActiveBar}
                hideBarsNumber={hideBarsNumber}
                animateActivity={animateActivity}
                activity={activityFor(provider.id)}
                finished={finished?.has(provider.id) ?? false}
                status={statusFor(statuses, baseProviderId(provider.id))}
                interactive={interactive}
                onHover={onHoverSlot}
                onOpen={(slotId) => {
                  if (draggedGestureRef.current) return;
                  onOpen?.(slotId);
                }}
              />
            ))}
      </div>

      {interactive ? (
        <button
          type="button"
          className="dock-pill__chevron"
          aria-label={t("Abrir painel")}
          tabIndex={-1}
          onClick={(event) => {
            event.stopPropagation();
            if (draggedGestureRef.current) return;
            onOpen?.();
          }}
        >
          <Chevron size={15} />
        </button>
      ) : (
        <span className="dock-pill__chevron">
          <Chevron size={15} />
        </span>
      )}
    </div>
  );
}
