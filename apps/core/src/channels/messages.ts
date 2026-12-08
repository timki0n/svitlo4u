/**
 * Telegram texts (HTML). Power notices keep the legacy bot's wording so subscribers see the same
 * messages; new ones (false alarm, admin alerts, /health) follow the same style.
 */
import {
  formatDurationLong,
  formatHHMM,
  KYIV_TZ,
  type PowerState,
  scheduleLink,
} from "@svitlo/domain";
import { DEFAULT_VOLTAGE_WATCH } from "../services/voltage.ts";
import type { SiteConfig } from "../sites-config.ts";

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const seconds = (ms: number) => Math.max(0, ms) / 1000;

/** "Світло ЗНИКЛО" — legacy power_monitor text plus a time line when the news is late. */
export function powerOffText(options: {
  at: number;
  detectedAt: number;
  previousSince: number | null;
  approximate: boolean;
  restore: string | null;
  tz: string;
}): string {
  const lines = ["🔔⚠️ Світло ЗНИКЛО."];
  if (options.previousSince !== null && options.previousSince <= options.at) {
    lines.push(
      `Час зі світлом: ${formatDurationLong(seconds(options.at - options.previousSince))}${options.approximate ? " (орієнтовно)" : ""}`,
    );
  }
  const late = lateLine("Зникло", options);
  if (late) lines.push(late);
  if (options.restore) lines.push(options.restore);
  return lines.join("\n");
}

/** "Світло ВІДНОВЛЕНО" — legacy text. */
export function powerOnText(options: {
  at: number;
  detectedAt: number;
  previousSince: number | null;
  approximate: boolean;
  outage: string | null;
  tz: string;
}): string {
  const lines = ["🔔✅ Світло ВІДНОВЛЕНО."];
  if (options.previousSince !== null && options.previousSince <= options.at) {
    lines.push(
      `Час без світла: ${formatDurationLong(seconds(options.at - options.previousSince))}${options.approximate ? " (орієнтовно)" : ""}`,
    );
  }
  const late = lateLine("Відновилося", options);
  if (late) lines.push(late);
  if (options.outage) lines.push(options.outage);
  return lines.join("\n");
}

/** When the change was noticed long after it happened (core was down), say when it happened. */
const LATE_AFTER_MS = 2 * 60_000;
function lateLine(
  verb: string,
  options: { at: number; detectedAt: number; approximate: boolean; tz: string },
): string | null {
  if (options.detectedAt - options.at < LATE_AFTER_MS) return null;
  return `${verb} ${options.approximate ? "орієнтовно о" : "о"} ${formatHHMM(options.at, options.tz)}.`;
}

const VOLTAGE_KIND = { low: "Низька", high: "Висока" } as const;

export function voltageAlertText(kind: "low" | "high", voltage: number, critical = false): string {
  if (critical) return `🚨 Критично низька напруга: ${voltage} В.\nВимкніть чутливу техніку.`;
  return `⚠️ ${VOLTAGE_KIND[kind]} напруга: ${voltage} В.\nБережіть техніку.`;
}

export function voltageStabilizedText(
  kind: "low" | "high",
  voltage: number,
  lastedMs: number,
): string {
  return (
    `✅ Напругу стабілізовано: ${voltage} В (середня за 2 хв).\n` +
    `${VOLTAGE_KIND[kind]} напруга трималася ${formatDurationLong(lastedMs / 1000)}`
  );
}

export const FALSE_ALARM_TEXT =
  "↩️ Хибна тривога: світло не зникало. Вибачте за попереднє повідомлення.";

/** Voltage readings older than this are not shown in /status. */
export const STATUS_VOLTAGE_MAX_AGE_MS = 5 * 60_000;

/** "🔌 Напруга: 228 В", marked when outside the normal band. */
export function voltageLine(voltage: number): string {
  const { low, high } = DEFAULT_VOLTAGE_WATCH;
  const mark = voltage < low ? " — низька" : voltage >= high ? " — висока" : "";
  return `🔌 Напруга: ${Math.round(voltage)} В${mark}`;
}

/**
 * /status — legacy wording, plus the plug's voltage while there is power. `unknown` with a `since`:
 * the building was heard until then and is silent now (its hub has no link), so neither «є» nor
 * «немає» is claimed; without one nothing was heard from it yet.
 */
export function statusText(options: {
  power: PowerState;
  since: number | null;
  now: number;
  plan: { restore: string; outage: string } | null;
  linkUrl: string;
  voltage?: { value: number; at: number | null } | null;
  /** For the time the building was last heard at (default: Kyiv). */
  tz?: string;
  /** «Обслуговування» going on: said instead of the light. */
  maintenance?: { since: number; until: number } | null;
}): string {
  const duration =
    options.since !== null ? formatDurationLong(seconds(options.now - options.since)) : "";
  const noSchedule = `⚠️ Не вдалося отримати ${scheduleLink({ tz: "UTC", linkUrl: options.linkUrl }, "графік")}`;
  if (options.maintenance) {
    const until = formatHHMM(options.maintenance.until, options.tz ?? KYIV_TZ);
    return `🛠 Обслуговування хаба до ${until}: світло зараз не відстежується.\n${options.plan?.outage ?? noSchedule}`;
  }
  if (options.power === "off") {
    const state = duration ? `❌ світла немає ${duration}` : "❌ світла немає";
    return `${state}\n${options.plan?.restore ?? noSchedule}`;
  }
  if (options.power === "on") {
    const state = duration ? `✅ світло є вже ${duration}` : "✅ світло є";
    const v = options.voltage;
    const fresh =
      v && v.at !== null && options.now - v.at <= STATUS_VOLTAGE_MAX_AGE_MS && v.value > 50;
    const lines = [state, ...(fresh ? [voltageLine(v.value)] : [])];
    return `${lines.join("\n")}\n${options.plan?.outage ?? noSchedule}`;
  }
  if (options.since !== null) {
    const heard = formatHHMM(options.since, options.tz ?? KYIV_TZ);
    return `❔ Стан світла невідомий: немає зв'язку з будинком з ${heard} (уже ${duration}).\n${options.plan?.outage ?? noSchedule}`;
  }
  return `❔ Стан світла поки невідомий: датчик ще не відповів.\n${options.plan?.outage ?? noSchedule}`;
}

/** The bot's help (`group`: in a group or a channel, where /sub is not a group's switch). */
export function startText(site: SiteConfig, group = false): string {
  return [
    `👋 Бот моніторингу живлення ${escapeHtml(site.name)} з ${scheduleLink({ tz: site.tz, linkUrl: site.linkUrl }, "графіками")} відключень YASNO.`,
    `Група: ${escapeHtml(site.yasno.group)}`,
    "",
    "/status — чи є світло зараз",
    "/today — графік на сьогодні",
    "/tomorrow — графік на завтра",
    group
      ? "/sub — особисті сповіщення, в особистому чаті з ботом"
      : "/sub — підписатись або відписатись від сповіщень",
  ].join("\n");
}

export function subscribeText(subscribed: boolean): string {
  return subscribed
    ? "✅ Ви підписані на сповіщення про світло.\nЩе раз /sub — щоб відписатись."
    : "🔕 Ви відписались від сповіщень.\nЩе раз /sub — щоб підписатись знову.";
}

/** Where a group's or a channel's notices are set: its building's owner, in the Mini App. */
const CHAT_SETTINGS = "застосунок → «Мої будинки» → «Чати й канали»";

/** /sub in a group or a channel: it is a person's own switch. */
export const SUB_PRIVATE_ONLY_TEXT = `🔔 /sub працює лише в особистому чаті з ботом — напишіть мені напряму. Сповіщення в цьому чаті вмикає й вимикає власник будинку: ${CHAT_SETTINGS}.`;

/** After /start <building>: this chat follows the building (`group`: a group or a channel). */
export function followText(site: SiteConfig, group = false): string {
  const first = `✅ Сюди приходитимуть сповіщення про світло в «${escapeHtml(site.name)}».`;
  return group
    ? `${first} Вимкнути їх або прибирати тут повідомлення не адмінів може власник будинку: ${CHAT_SETTINGS}.`
    : `${first} /sub — вимкнути.`;
}

const PICK_ABOUT = "👋 Бот показує, чи є світло у вашому будинку, і графіки відключень.";

/**
 * Plain /start in a private chat, over the buttons of the public buildings. `current`: the building
 * the chat has chosen already when no button names it (one opened by its link, an owner's).
 */
export function pickText(current: SiteConfig | null = null): string {
  return current
    ? `${PICK_ABOUT} Зараз ваш будинок: «${escapeHtml(current.name)}». Можна обрати інший:`
    : `${PICK_ABOUT} Оберіть свій будинок:`;
}

/** In the picker: before the name of the building the chat has chosen already. */
export const PICK_MARK = "✓ ";
/** The picker's last button: the Mini App, where a building is found by its address. */
export const PICK_SEARCH_BUTTON = "Знайти за адресою";
/** A button of an old picker whose building is no longer offered. */
export const PICK_GONE_TEXT = "Такого будинку вже немає в списку";

/** The address of a building's page. */
export function sitePageUrl(site: SiteConfig): string {
  return `${site.linkUrl.replace(/\/+$/, "")}/${site.id}`;
}

export const CLAIM_PRIVATE_TEXT = "Відкрийте це посилання в особистому чаті з ботом.";
export const CLAIM_BAD_CODE_TEXT =
  "❌ Код не підходить. Відскануйте QR-код з наклейки хаба ще раз.";
export const CLAIM_TAKEN_TEXT =
  "🔒 У цього хаба вже є власник. Якщо хаб тепер ваш, попросіть попереднього власника звільнити його: назва будинку вгорі застосунку → «Звільнити хаб».";
export const CLAIM_FAILED_TEXT =
  "❌ Не вдалося створити будинок. Відскануйте QR-код з наклейки хаба ще раз.";

export function claimStreetText(hubId: string): string {
  return [
    `🔑 Хаб ${escapeHtml(hubId)} тепер ваш.`,
    "",
    "Де він стоїть? Напишіть вулицю (наприклад «Хрещатик»): за адресою я дізнаюсь вашу чергу відключень (Київ).",
  ].join("\n");
}

export function claimHouseText(street: string): string {
  return `Вулиця: ${escapeHtml(street)}.\n\nНапишіть номер будинку.`;
}

export const CLAIM_NO_STREET_TEXT =
  "Не знайшов такої вулиці в YASNO. Спробуйте інакше: лише назву, без «вул.», наприклад «Хрещатик».";
export const CLAIM_NO_HOUSE_TEXT =
  "Не знайшов такого будинку. Напишіть номер інакше, наприклад «12» або «12А».";
export const CLAIM_NO_GROUP_TEXT =
  "YASNO не знає черги цього будинку. Напишіть номер ще раз і оберіть інший варіант.";

export function claimNameText(group: string, address: string): string {
  return [
    `${escapeHtml(address)}: черга ${escapeHtml(group)}.`,
    "",
    "Як назвати будинок? Напишіть назву у відповідь, наприклад «Дім на Оболоні».",
  ].join("\n");
}

/** The owner's welcome: the building, its page, where the notices go. */
export function ownerWelcomeText(site: SiteConfig, hubId: string): string {
  return [
    `✅ Готово! Хаб ${escapeHtml(hubId)} ваш: «${escapeHtml(site.name)}», черга ${escapeHtml(site.yasno.group)}.`,
    "",
    `Сторінка будинку: ${sitePageUrl(site)}${site.access === "link" ? " (лише за посиланням)" : ""}`,
    "Сповіщення про світло і про стан хаба приходитимуть сюди.",
    "Щоб їх отримував увесь дім, додайте бота в чат будинку кнопкою нижче.",
  ].join("\n");
}

/** Notes the admin sends a hub's owners with «Дати знати» under an alert. */
export const OWNER_NOTES = {
  gap: (site: SiteConfig) =>
    [
      `📶 ${escapeHtml(site.name)}: хаб інколи не чує свою розетку — це проблема зі зв'язком, не світло.`,
      "Що слабший зв'язок, то пізніше приходять сповіщення про відключення. Поставте хаб і розетку ближче одне до одного або так, щоб між ними було менше стін і металу.",
    ].join("\n"),
} satisfies Record<string, (site: SiteConfig) => string>;

export type OwnerNote = keyof typeof OWNER_NOTES;

export const SUB_ADMINS_ONLY_TEXT =
  "🔒 Підписати групу чи топік на сповіщення може лише адміністратор групи.";

export function shadowHeader(siteId: string, targets: number): string {
  return `🧪 <b>shadow</b> · ${escapeHtml(siteId)} → ${targets} ${plural(targets, "чат", "чати", "чатів")}`;
}

/** Shadow mode: how long detection and delivery took. */
export function latencyFooter(eventAt: number, detectedAt: number | null, now: number): string {
  const parts: string[] = [];
  if (detectedAt !== null) parts.push(`виявлено через ${formatSeconds(detectedAt - eventAt)}`);
  parts.push(`відправка через ${formatSeconds(now - (detectedAt ?? eventAt))} після виявлення`);
  return `⏱ ${parts.join(" · ")}`;
}

export function formatSeconds(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  return s < 10 ? `${s.toFixed(1)} с` : `${Math.round(s)} с`;
}

/** Age for /health: "12 с тому", "5 хв тому", "3 год 2 хв тому", "ніколи". */
export function formatAge(at: number | null, now: number): string {
  if (at === null) return "ніколи";
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s} с тому`;
  if (s < 3600) return `${Math.floor(s / 60)} хв тому`;
  return `${formatDurationLong(s)} тому`;
}

export function plural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

export function powerLabel(power: PowerState): string {
  return power === "on" ? "є" : power === "off" ? "немає" : "невідомо";
}
