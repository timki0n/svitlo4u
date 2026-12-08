import { useEffect, useState } from "react";
import { type AddressBook, type AddressLink, ApiError, api } from "./api.ts";
import { hhmm } from "./format.ts";
import { inMiniApp } from "./telegram.ts";
import { BackLink, Header, Icon } from "./ui.tsx";

const TZ = "Europe/Kyiv";

type Building = AddressBook["buildings"][number];

/**
 * «Адреси будинків» (#/addresses; the admin, from «Знайти мій будинок»): the addresses the search
 * finds each building by, the ones given there with «Це «…»». Every public building is listed, so
 * one without an address shows too; a wrong or repeated address is removed here.
 */
export function AddressesScreen() {
  const [book, setBook] = useState<AddressBook | null>(null);
  const [problem, setProblem] = useState<"admins" | "failed" | null>(inMiniApp() ? null : "admins");

  useEffect(() => {
    if (!inMiniApp()) return;
    let stopped = false;
    api.addressBook().then(
      (next) => {
        if (!stopped) setBook(next);
      },
      (e: unknown) => {
        console.error(e);
        if (stopped) return;
        const denied = e instanceof ApiError && (e.status === 401 || e.status === 403);
        setProblem(denied ? "admins" : "failed");
      },
    );
    return () => {
      stopped = true;
    };
  }, []);

  return (
    <main className="screen">
      <Header>
        <BackLink href="#/add" />
      </Header>
      <h1 className="title">Адреси будинків</h1>
      {problem === "admins" && (
        <p className="muted mine-note">Цей екран лише для адміністратора.</p>
      )}
      {problem === "failed" && (
        <p className="notice" role="alert">
          Не вдалося отримати адреси. Спробуйте трохи згодом.
        </p>
      )}
      {!book && !problem && <p className="muted mine-note">Завантаження…</p>}
      {book && (
        <p className="muted mine-note">
          За цими адресами пошук знаходить будинок. Щоб додати адресу, знайдіть її в «Знайти мій
          будинок» і виберіть будинок.
        </p>
      )}
      {book?.buildings.map((building) => (
        <BuildingAddresses key={building.id} building={building} onChange={setBook} />
      ))}
    </main>
  );
}

function BuildingAddresses({
  building,
  onChange,
}: {
  building: Building;
  onChange: (book: AddressBook) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const head = `addresses-${building.id}`;

  const remove = async (address: AddressLink) => {
    setBusy(true);
    setFailed(false);
    try {
      onChange(await api.removeAddress(address.street, address.house));
      setOpen(null);
    } catch (e) {
      console.error(e);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mine-group" aria-labelledby={head}>
      <h2 className="small-label" id={head}>
        {building.name}
      </h2>
      {building.access !== "public" && (
        <p className="warn-line">
          {building.access === "link"
            ? "Будинок лише за посиланням: пошук його не показує."
            : "Цього будинку вже немає: пошук його не показує."}
        </p>
      )}
      {building.own && (
        <p className="muted mine-note">
          Адреса від власника: {building.own}
          {building.access === "public" ? " — пошук знаходить будинок і за нею." : "."}
        </p>
      )}
      {building.addresses.length === 0 ? (
        !building.own && <p className="muted mine-note">Адрес ще немає.</p>
      ) : (
        <div className="mine-list" data-indent="chat">
          {building.addresses.map((address) => {
            const key = `${address.street}:${address.house}`;
            const expanded = open === key;
            const more = `address-${address.street}-${address.house}`;
            return (
              <div className="mine-item" key={key}>
                <button
                  className="mine-open mine-row"
                  type="button"
                  aria-expanded={expanded}
                  aria-controls={expanded ? more : undefined}
                  onClick={() => {
                    setOpen(expanded ? null : key);
                    setFailed(false);
                  }}
                >
                  <span className="mine-tile" data-size="sm" aria-hidden="true">
                    <Icon name="pin" color="var(--muted)" />
                  </span>
                  <span className="mine-text">
                    <span className="mine-name">{address.text}</span>
                    <span className="mine-line">{addedLine(address)}</span>
                  </span>
                  <span className="mine-chevron" aria-hidden="true">
                    <Icon name="chevron" color="var(--muted)" />
                  </span>
                </button>
                {expanded && (
                  <div className="mine-more" id={more}>
                    <div className="hub-confirm">
                      <p className="muted">{removeNote(building, address)}</p>
                      <div className="hub-actions">
                        <button
                          className="button"
                          data-kind="danger"
                          type="button"
                          disabled={busy}
                          onClick={() => void remove(address)}
                        >
                          Прибрати адресу
                        </button>
                        <button className="button" type="button" onClick={() => setOpen(null)}>
                          Скасувати
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {failed && (
        <p className="warn-line" role="alert">
          Не вдалося прибрати адресу.
        </p>
      )}
    </section>
  );
}

/**
 * «додано 14 листопада» (the year when it is not this one); a twice-given address adds the time,
 * so its two rows tell apart: «додано 15 листопада, 07:07 · повтор».
 */
function addedLine(address: AddressLink): string {
  const at = new Date(address.createdAt);
  const thisYear = new Date().getFullYear() === at.getFullYear();
  const date = at.toLocaleDateString("uk-UA", {
    day: "numeric",
    month: "long",
    ...(thisYear ? {} : { year: "numeric" }),
    timeZone: TZ,
  });
  return address.duplicate
    ? `додано ${date}, ${hhmm(address.createdAt, TZ)} · повтор`
    : `додано ${date}`;
}

/** What removing it changes: a twice-given address is still found by the other one. */
function removeNote(building: Building, address: AddressLink): string {
  if (building.access !== "public") return "Адресу буде прибрано зі списку.";
  return address.duplicate
    ? `Ця адреса є в списку ще раз, тож пошук і далі знаходитиме тут «${building.name}».`
    : `Пошук більше не знаходитиме тут «${building.name}».`;
}
