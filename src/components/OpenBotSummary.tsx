import { Bot, ChevronRight } from "lucide-react";
import { useState, type CSSProperties, type ReactElement } from "react";
import { wrongAccount } from "../lib/accounts";
import { antigravityAccounts, sessionPools } from "../lib/accountsOverview";
import { t } from "../lib/i18n";
import {
  averagePools,
  botName,
  isOpenBotSlot,
  modelLabel,
  runtimeInfo,
  type OpenBotAccount,
  type OpenBotBot
} from "../lib/openbot";
import { displayKind, displayWord, featuredWindow, shownPercent } from "../lib/quota";
import { readJson, writeJson } from "../lib/storage";
import type { HeadlineWindow, PercentDisplay, ProviderUsage } from "../types";
import { ProviderChip } from "./ProviderIcon";

type Row = { key: string; ids: (string | null)[]; member?: ProviderUsage };

/**
 * One row per account: OpenBot's folders in order, the ones that turned out to
 * be the same account folded together. Without that list, the accounts with a
 * reading are enough.
 */
function accountRows(members: ProviderUsage[], accounts?: OpenBotAccount[]): Row[] {
  if (!accounts?.length) return members.map((member) => ({ key: member.id, ids: [], member }));
  const byId = new Map(members.map((member) => [member.id, member]));
  const rows: Row[] = [];
  for (const account of accounts) {
    const same = account.slot ? rows.find((row) => row.member?.id === account.slot || row.key === account.slot) : undefined;
    if (same) {
      same.ids.push(account.id);
      continue;
    }
    rows.push({ key: account.slot ?? "folder-" + account.id, ids: [account.id], member: account.slot ? byId.get(account.slot) : undefined });
  }
  for (const member of members) {
    if (!rows.some((row) => row.member?.id === member.id)) rows.push({ key: member.id, ids: [], member });
  }
  return rows;
}

/** Which engine groups are open, kept between runs. */
const OPEN_KEY = "aidock.openbot.openEngines";

function BotAvatar({ bot }: { bot: OpenBotBot }) {
  return (
    <span className="bot-avatar" style={{ "--bot-hue": bot.hue } as CSSProperties} aria-hidden="true">
      {botName(bot.name).tag}
    </span>
  );
}

function EngineChip({ engine, providerId, size = 12 }: { engine: string; providerId: string | null; size?: number }) {
  if (engine === "antigravity") return <ProviderChip providerId="antigravity" size={size} />;
  return providerId ? (
    <ProviderChip providerId={providerId} size={size} />
  ) : (
    <span className="provider-chip openbot-runtime__generic" aria-hidden="true">
      <Bot size={size} />
    </span>
  );
}

/** A labeled bar for one pool or window of one account. */
function Meter({ label, value, color }: { label: string; value: number; color?: string }) {
  return (
    <span className="openbot-account__pool">
      <small>
        {label}
        <b>{value}%</b>
      </small>
      <i className="accounts__track">
        <i style={{ width: value + "%", background: color }} />
      </i>
    </span>
  );
}

/** One figure in a closed engine row: the pool name, when there is more than one, and its number. */
type Figure = { label: string | null; value: number; providerId: string };

type Engine = {
  key: string;
  name: string;
  providerId: string | null;
  /** Bots of OpenBot that run on this engine. */
  bots: number;
  busy: boolean;
  figures: Figure[];
  /** Accounts or readings inside it; the arrow shows when there is more than one. */
  rows: ReactElement[];
  note?: string | null;
};

/**
 * Everything inside OpenBot: its bots (who is working now, and on the page all
 * of them), then each engine it can use with the room left. An engine with more
 * than one account opens with an arrow: closed it shows the average of its
 * accounts, open each account with its own bar.
 */
export function OpenBotSummary({
  provider,
  providers,
  runtimes,
  accounts,
  bots = [],
  display,
  headline,
  full = false
}: {
  provider: ProviderUsage;
  /** Every provider the dock reads, for the engines' numbers. */
  providers: ProviderUsage[];
  runtimes: string[];
  accounts?: OpenBotAccount[];
  bots?: OpenBotBot[];
  display: PercentDisplay;
  headline: HeadlineWindow;
  /** The provider page lists every bot; the hover card only the busy ones. */
  full?: boolean;
}) {
  const [open, setOpen] = useState<string[]>(() => readJson<string[]>(OPEN_KEY, []));
  const toggle = (key: string) =>
    setOpen((current) => {
      const next = current.includes(key) ? current.filter((item) => item !== key) : [...current, key];
      writeJson(OPEN_KEY, next);
      return next;
    });

  const members = provider.members ?? [];
  const running = bots.filter((bot) => bot.running);
  const word = (id: string) => displayWord(display, id);
  const headerKind = displayKind(display, "antigravity");

  // Antigravity: OpenBot's own accounts first, then the ones only the Antigravity app uses.
  const rows = accountRows(members, accounts);
  const others = antigravityAccounts(providers).filter((item) => !rows.some((row) => row.member?.id === item.id));
  const botsOf = (row: Row) =>
    bots.filter((bot) => (bot.accountId != null && row.ids.includes(bot.accountId)) || (row.member && bot.account === row.member.id));
  const pct = (value: number, id: string) => shownPercent(value, display, id);
  const poolName = (label: string) => (label === "Claude" ? "Claude + GPT" : label);
  let stopped = 0;

  const accountRow = (row: Row, outside = false) => {
    const used = botsOf(row).length;
    const usedText = used ? (used === 1 ? t("1 bot") : t("{count} bots", { count: String(used) })) : null;
    const member = row.member;
    if (!member) {
      stopped += 1;
      return (
        <div key={row.key} className="openbot-account is-off">
          <span className="openbot-account__name">
            <strong>{t("Conta parada {number}", { number: String(stopped) })}</strong>
            <small>{usedText ? usedText + " · " + t("sem leitura agora") : t("sem leitura agora")}</small>
          </span>
        </div>
      );
    }
    const pools = sessionPools(member);
    const wrong = wrongAccount(member);
    const note = wrong
      ? t("conta errada")
      : outside
        ? t("fora do OpenBot")
        : !isOpenBotSlot(member.id)
          ? t("também no Antigravity")
          : !member.connected
            ? t("fechado")
            : member.stale
              ? t("leitura antiga")
              : null;
    return (
      <div key={row.key} className={"openbot-account" + (member.connected && !member.stale ? "" : " is-off")}>
        <span className="openbot-account__name">
          <strong>{member.name.replace(/^Antigravity\s*·\s*/i, "")}</strong>
          {note || usedText ? <small className={wrong ? "is-wrong" : ""}>{[usedText, note].filter(Boolean).join(" · ")}</small> : null}
        </span>
        {pools.length ? (
          pools.map((pool) => <Meter key={pool.id} label={poolName(pool.label)} value={pct(pool.remaining, member.id)} color={pool.color} />)
        ) : (
          <small className="openbot-account__empty">{t("sem dados de quota")}</small>
        )}
      </div>
    );
  };

  const antigravityMembers = [...rows.flatMap((row) => (row.member ? [row.member] : [])), ...others];
  const averages = averagePools(antigravityMembers);
  const antigravityRows = [...rows.map((row) => accountRow(row)), ...others.map((item) => accountRow({ key: item.id, ids: [], member: item }, true))];
  const engines: Engine[] = [
    {
      key: "antigravity",
      name: "Antigravity",
      providerId: "antigravity",
      bots: bots.filter((bot) => bot.provider === "antigravity").length,
      busy: running.some((bot) => bot.provider === "antigravity"),
      figures: averages.map((item) => ({ label: item.label === "Claude" ? "Claude+GPT" : item.label, value: pct(item.remaining, "antigravity"), providerId: "antigravity" })),
      rows: antigravityRows,
      note: averages.length ? null : t("sem leitura agora")
    }
  ];

  // The other engines: the ones OpenBot has installed or a bot runs on, and every
  // other AI the dock reads, so all limits sit in one place.
  const engineKeys = [...new Set([...runtimes, ...bots.map((bot) => bot.provider)])].filter((key) => key && key !== "antigravity");
  const readingFor = (key: string) => runtimeInfo(key).providerId;
  for (const item of providers) {
    if (item.id.startsWith("antigravity") || item.members || (!item.connected && !item.windows.length)) continue;
    if (!engineKeys.some((key) => readingFor(key) === item.id || key === item.id)) engineKeys.push(item.id);
  }
  for (const key of engineKeys) {
    const providerId = readingFor(key) ?? (providers.some((item) => item.id === key) ? key : null);
    const reading = providerId ? providers.find((item) => item.id === providerId) : undefined;
    const window = reading ? featuredWindow(reading, headline) : null;
    const value = window && !window.amount ? pct(window.remainingPercent, reading!.id) : null;
    const name = reading && !runtimeInfo(key).providerId && key === reading.id ? reading.name : runtimeInfo(key).name;
    engines.push({
      key,
      name,
      providerId,
      bots: bots.filter((bot) => bot.provider === key).length,
      busy: running.some((bot) => bot.provider === key),
      figures: value != null ? [{ label: null, value, providerId: reading!.id }] : [],
      rows: [],
      note: window?.amount
        ? window.amount
        : !reading
          ? t("sem leitura agora")
          : reading.stale
            ? t("leitura antiga")
            : !reading.connected && value == null
              ? t("fechado")
              : null
    });
  }

  return (
    <div className="openbot-summary">
      {bots.length ? (
        <>
          <div className="openbot-summary__head">
            <span className="openbot-summary__label">{bots.length === 1 ? t("1 bot") : t("{count} bots", { count: String(bots.length) })}</span>
            <small className={running.length ? "is-busy" : ""}>
              {running.length ? t("{count} trabalhando", { count: String(running.length) }) : t("todos parados")}
            </small>
          </div>
          {(full ? bots : running).length ? (
            <ul className="openbot-bots">
              {(full ? bots : running).map((bot) => {
                const { label } = botName(bot.name);
                const account = bot.account ? providers.find((item) => item.id === bot.account) : undefined;
                return (
                  <li key={bot.name} className={bot.running ? "is-running" : ""}>
                    <BotAvatar bot={bot} />
                    <span className="openbot-bots__copy">
                      <strong>{label}</strong>
                      <small>
                        {runtimeInfo(bot.provider).name}
                        {bot.model ? " · " + modelLabel(bot.model) : ""}
                        {account ? " · " + account.name.replace(/^Antigravity\s*·\s*/i, "") : ""}
                      </small>
                    </span>
                    {bot.running ? <i className="openbot-bots__live" aria-label={t("trabalhando")} /> : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </>
      ) : null}

      <div className="openbot-summary__head">
        <span className="openbot-summary__label">{t("Motores e contas")}</span>
        <small>{"% " + word("antigravity")}</small>
      </div>
      <div className="openbot-engines">
        {engines.map((engine) => {
          const expandable = engine.rows.length > 1;
          const isOpen = expandable && open.includes(engine.key);
          const panelId = "openbot-engine-" + engine.key;
          const detail = [
            expandable ? t("{count} contas", { count: String(engine.rows.length) }) : null,
            engine.bots ? (engine.bots === 1 ? t("1 bot") : t("{count} bots", { count: String(engine.bots) })) : null,
            engine.note
          ]
            .filter(Boolean)
            .join(" · ");
          const figureList = engine.figures.map((figure) => (
            <span key={figure.label ?? "value"} className="openbot-engine__figure">
              {figure.label ? <small>{figure.label}</small> : null}
              <b>{figure.value}%</b>
              {/* Claude counts what was used while the column counts what is left: say so on that number. */}
              {displayKind(display, figure.providerId) !== headerKind ? <small>{word(figure.providerId)}</small> : null}
            </span>
          ));
          const head = (
            <>
              {expandable ? <ChevronRight size={14} className="openbot-engine__arrow" aria-hidden="true" /> : <span className="openbot-engine__arrow" aria-hidden="true" />}
              <EngineChip engine={engine.key} providerId={engine.providerId} />
              <span className="openbot-engine__copy">
                <strong>{engine.name}</strong>
                {detail ? <small>{detail}</small> : null}
                {engine.figures.length > 1 ? <span className="openbot-engine__figures openbot-engine__figures--row">{figureList}</span> : null}
              </span>
              {engine.busy ? <i className="openbot-runtime__busy openbot-engine__busy" aria-label={t("trabalhando")} /> : null}
              {/* Two pools (Antigravity) go on their own line, so the name never gets cut. */}
              {engine.figures.length === 1 ? <span className="openbot-engine__figures">{figureList}</span> : null}
            </>
          );
          return (
            <div key={engine.key} className={"openbot-engine" + (isOpen ? " is-open" : "")}>
              {expandable ? (
                <button
                  type="button"
                  className="openbot-engine__head"
                  aria-expanded={isOpen}
                  aria-controls={panelId}
                  title={isOpen ? t("Mostrar só a média") : t("Mostrar cada conta")}
                  aria-label={engine.name + ": " + (isOpen ? t("Mostrar só a média") : t("Mostrar cada conta"))}
                  onClick={(event) => {
                    // The hover card opens the panel on a click; the arrow only opens this engine.
                    event.stopPropagation();
                    toggle(engine.key);
                  }}
                >
                  {head}
                </button>
              ) : (
                <div className="openbot-engine__head">{head}</div>
              )}
              {isOpen ? (
                <div id={panelId} className="openbot-summary__accounts openbot-engine__accounts">
                  {engine.rows}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}
