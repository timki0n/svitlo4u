import { lazy, Suspense, useEffect, useState } from "react";
import { AboutScreen } from "./About.tsx";
import { AddScreen } from "./Add.tsx";
import { AddressesScreen } from "./Addresses.tsx";
import { Guard } from "./Guard.tsx";
import { HistoryScreen } from "./History.tsx";
import { useLive } from "./live.ts";
import { MineScreen } from "./Mine.tsx";
import { NowScreen } from "./Now.tsx";
import { RenderSchedule } from "./Render.tsx";
import { ScheduleScreen } from "./Schedule.tsx";
import { Header, Nav, type Tab } from "./ui.tsx";

/** The game (its puzzles and the facade) loads only when opened. */
const GameScreen = lazy(() => import("./game/GameScreen.tsx"));
/** «Віджет на iPhone» carries the widget script's text: also only when opened. */
const WidgetScreen = lazy(() => import("./Widget.tsx"));
/** «Світловий рік», its slides and its share picture: only when opened. */
const WrappedScreen = lazy(() => import("./wrapped/WrappedScreen.tsx"));
const RenderWrapped = lazy(() =>
  import("./wrapped/WrappedScreen.tsx").then((m) => ({ default: m.RenderWrapped })),
);

function tabFromHash(): Tab {
  const hash = location.hash.replace(/^#\/?/, "");
  if (hash === "game" || hash.startsWith("game/")) return "game";
  // «Мої будинки» (the button by the building's name) and «Знайти мій будинок» from there;
  // «Про проєкт» (the link at the right of the header) and «Віджет на iPhone» from there;
  // the admin's «Адреси будинків» from «Знайти мій будинок»
  if (hash === "my" || hash.startsWith("my/")) return "my"; // #/my/<id>: one of my buildings
  if (hash === "add" || hash === "addresses" || hash === "about" || hash === "widget") return hash;
  return hash === "schedule" || hash === "history" ? hash : "now";
}

/** #/render/<site>/<today|tomorrow>: the schedule picture for Telegram (see Render.tsx). */
function renderTarget(): { siteId: string; which: "today" | "tomorrow" } | null {
  const m = /^#\/render\/([a-z0-9][a-z0-9-]*)\/(today|tomorrow)$/.exec(location.hash);
  return m ? { siteId: m[1] as string, which: m[2] as "today" | "tomorrow" } : null;
}

/** #/render/wrapped/<site>/<story|og>: the share picture of «Світловий рік», for the core. */
function wrappedCard(): { siteId: string; format: "story" | "og" } | null {
  const m = /^#\/render\/wrapped\/([a-z0-9][a-z0-9-]*)\/(story|og)$/.exec(location.hash);
  return m ? { siteId: m[1] as string, format: m[2] as "story" | "og" } : null;
}

/** svitlo4u.info/<id>/wrapped: the building's «Світловий рік». */
function wrappedPage(): string | null {
  const m = /^\/([a-z0-9][a-z0-9-]{0,39})\/wrapped\/?$/.exec(location.pathname);
  return m ? (m[1] as string) : null;
}

/** The building in the address (/<id>), or null: the person's own or the default (/, /my). */
function siteFromPath(): string | null {
  const path = location.pathname.replace(/\/+$/, "");
  if (path === "/my") return null;
  const m = /^\/([a-z0-9][a-z0-9-]{0,39})$/.exec(path);
  return m ? (m[1] as string) : null;
}

/** The bot's «Мої будинки» opens /my: the same screen as #/my, so the tabs work from there. */
function openMy(): void {
  if (location.pathname.replace(/\/+$/, "") === "/my")
    history.replaceState(null, "", `/${location.search}#/my`);
}

export function App() {
  openMy();
  const card = wrappedCard();
  if (card)
    return (
      <Suspense fallback={null}>
        <RenderWrapped siteId={card.siteId} format={card.format} />
      </Suspense>
    );
  const render = renderTarget();
  if (render) return <RenderSchedule siteId={render.siteId} which={render.which} />;
  const year = wrappedPage();
  if (year)
    return (
      <Suspense fallback={<div className="wrapped-wait" />}>
        <WrappedScreen siteId={year} />
      </Suspense>
    );
  return <Site siteId={siteFromPath()} />;
}

function Site({ siteId }: { siteId: string | null }) {
  const [tab, setTab] = useState<Tab>(tabFromHash);
  // «Назад» from a sub-screen returns to the tab it was opened from.
  const [lastMain, setLastMain] = useState<Tab>("now");
  const back = lastMain === "now" ? "#/" : `#/${lastMain}`;
  const live = useLive(siteId);

  useEffect(() => {
    const sub = ["my", "add", "addresses", "about", "widget"];
    if (!sub.includes(tab)) setLastMain(tab);
  }, [tab]);

  useEffect(() => {
    const onHash = () => {
      setTab(tabFromHash());
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    const name = live.site?.name ?? "ЖК 4U";
    const title = live.widget?.title;
    document.title = title ? `${title} · ${name}` : `Світло · ${name}`;
  }, [live.site, live.widget]);

  if (live.notFound) {
    return (
      <div className="app">
        <main className="screen card empty">
          <h2>Такого будинку немає</h2>
          <p>Перевірте адресу. Можливо, посилання застаріло.</p>
          <a className="button" href="/">
            На головну
          </a>
        </main>
      </div>
    );
  }

  return (
    <div className="app">
      {live.error && !live.state && (
        <p className="notice" role="alert">
          Не вдалося отримати дані. Перевірте з'єднання — сторінка спробує ще раз сама.
        </p>
      )}
      <Guard key={tab}>
        {tab === "now" && <NowScreen live={live} />}
        {tab === "schedule" && <ScheduleScreen live={live} />}
        {tab === "history" && <HistoryScreen site={live.site} now={live.now} />}
        {tab === "my" && <MineScreen live={live} back={back} />}
        {tab === "add" && <AddScreen />}
        {tab === "addresses" && <AddressesScreen />}
        {tab === "about" && <AboutScreen back={back} />}
        {tab === "widget" && (
          <Suspense fallback={<main className="screen" />}>
            <WidgetScreen live={live} back="#/about" />
          </Suspense>
        )}
        {tab === "game" && (
          <Suspense
            fallback={
              <main className="screen">
                <Header>
                  <span className="label">Гра</span>
                </Header>
                <p className="muted">Завантаження…</p>
              </main>
            }
          >
            <GameScreen live={live} />
          </Suspense>
        )}
      </Guard>
      <Nav tab={tab} site={live.site} />
    </div>
  );
}
