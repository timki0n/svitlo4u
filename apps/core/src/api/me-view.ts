/**
 * What the Mini App's personal part answers (api/me.ts). Types only, no imports: the web app
 * imports them as they are.
 */

/** A hub's last report as its owner sees it. */
export type HubStatus = {
  lastReportAt: number | null;
  fw: string | null;
  paired: boolean | null;
  mains: "on" | "off" | "unknown" | null;
  voltage: number | null;
  /** Short silences of the plug since the hub started: gaps of the radio link, not the light. */
  linkGaps: number | null;
  /** How soon an outage is told, s: the hub waits this long a silence (longer for a weak signal). */
  alertDelay: number | null;
  /** The plug's signal at the hub, dBm (averaged). */
  rssi: number | null;
  /** The router's Wi-Fi signal at the hub, dBm; null from firmware before 0.2.5. */
  wifiRssi: number | null;
};

/** A group (or one of its topics) or a channel that gets the building's notices. */
export type OwnedChat = {
  chatId: number;
  /** A forum topic, 0 for the whole chat. */
  threadId: number;
  kind: "group" | "channel";
  title: string | null;
  /**
   * Clean («Видаляти повідомлення не адмінів»): the bot deletes every message but its admins' and
   * every command, theirs too.
   */
  feed: boolean;
  /** The building's notices come here («Надсилати сповіщення»). */
  notify: boolean;
  /** What is missing for it to work: ok, or the right the bot needs. */
  bot: "ok" | "no-delete" | "no-post";
  /** Set in sites.yaml (the server): shown, not changed here. */
  fixed: boolean;
};

/**
 * A building the person owns: by its hub (claimed with the sticker), or named an owner in
 * sites.yaml (ЖК 4U, which has no hub).
 */
export type OwnedBuilding = {
  site: {
    id: string;
    name: string;
    access: "public" | "link";
    /** Its owner created it in the bot: its name and its address are theirs to change. */
    renamable: boolean;
    /** The address its owner gave («вул. Хрещатик, 22»); null when none was kept. */
    address: string | null;
    /** Its queue of outages («12.1»). */
    group: string;
  };
  /** The light there now (with `maintenance`: as it was when that began). */
  power: "on" | "off" | "unknown";
  since: number | null;
  /** «Обслуговування»: nothing is recorded or announced until `until`. */
  maintenance: { since: number; until: number } | null;
  /** The person's hub there (its status, release), null for a building without one. */
  hub: { id: string; status: HubStatus } | null;
  chats: OwnedChat[];
};

export type MeView = {
  user: { id: number; firstName: string };
  /** My building (the Mini App opens on it); null: none chosen yet. */
  siteId: string | null;
  /** Buildings kept at hand (★), any of them may be opened. */
  favorites: { id: string; name: string }[];
  /** The developer (the admin chat's user): only they give a public building its address. */
  admin: boolean;
  /**
   * «Мої будинки»: `groupLink` adds the bot to the building's group chat, `channelLink` to a
   * channel (as an admin that posts).
   */
  buildings: (OwnedBuilding & { groupLink: string | null; channelLink: string | null })[];
};
