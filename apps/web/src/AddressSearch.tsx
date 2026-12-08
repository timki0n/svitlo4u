import { useEffect, useRef, useState } from "react";
import { type AddressItem, type AddressPick, api } from "./api.ts";

/** The search waits for a pause in typing. */
const DEBOUNCE_MS = 300;
/** YASNO lists this many houses of a street before a number is typed. */
const FIRST_HOUSES = 20;

/**
 * A Kyiv address from YASNO's search: the street, then the house («Знайти мій будинок», and an
 * owner's building that moved). `onPick` gets it once both are chosen, null once it is changed.
 */
export function AddressSearch({
  onPick,
  failed: otherFailed = false,
  label = "Адреса",
}: {
  onPick: (pick: AddressPick | null) => void;
  /** Something done with the address failed too (the same notice). */
  failed?: boolean;
  label?: string;
}) {
  const [streetText, setStreetText] = useState("");
  const [streets, setStreets] = useState<AddressItem[] | null>(null);
  const [street, setStreet] = useState<AddressItem | null>(null);
  const [houseText, setHouseText] = useState("");
  const [houses, setHouses] = useState<AddressItem[] | null>(null);
  const [house, setHouse] = useState<AddressItem | null>(null);
  const [failed, setFailed] = useState(false);
  const picked = useRef(onPick);
  picked.current = onPick;

  // Streets as the person types.
  useEffect(() => {
    const text = streetText.trim();
    if (street || text.length < 2) {
      setStreets(null);
      return;
    }
    return debounced(
      DEBOUNCE_MS,
      (signal) =>
        api.streets(text, signal).then((r) => {
          setStreets(r.streets);
          setFailed(false);
        }),
      setFailed,
    );
  }, [streetText, street]);

  // The street's houses: the first ones at once, then by the number typed.
  useEffect(() => {
    if (!street || house) {
      setHouses(null);
      return;
    }
    return debounced(
      houseText.trim() ? DEBOUNCE_MS : 0,
      (signal) =>
        api.houses(street.id, houseText, signal).then((r) => {
          setHouses(r.houses);
          setFailed(false);
        }),
      setFailed,
    );
  }, [street, houseText, house]);

  useEffect(() => {
    picked.current(
      street && house
        ? { street: street.id, house: house.id, streetName: street.name, houseName: house.name }
        : null,
    );
  }, [street, house]);

  // What a screen reader hears as the results change.
  const status = streets
    ? `Вулиць знайдено: ${streets.length}`
    : houses
      ? `Будинків знайдено: ${houses.length}`
      : "";

  return (
    <section className="card" aria-label={label}>
      {street ? (
        <>
          <span className="small-label">{label}</span>
          <div className="picked">
            <span>
              {street.name}
              {house ? `, ${house.name}` : ""}
            </span>
            <button
              className="button"
              data-kind="quiet"
              type="button"
              aria-label={house ? "Змінити будинок" : "Змінити вулицю"}
              onClick={() => {
                if (house) {
                  setHouse(null);
                  setHouseText("");
                } else setStreet(null);
              }}
            >
              Змінити
            </button>
          </div>
        </>
      ) : (
        <>
          <label className="field-label">
            <span className="small-label">Вулиця в Києві</span>
            <input
              className="field"
              type="search"
              enterKeyHint="search"
              placeholder="Наприклад, Хрещатик"
              value={streetText}
              maxLength={60}
              onChange={(e) => setStreetText(e.target.value)}
              // biome-ignore lint/a11y/noAutofocus: the address is what the screen is for now
              autoFocus
            />
          </label>
          {streets?.length === 0 && (
            <p className="muted hub-note">
              Такої вулиці не знайшли. Спробуйте лише назву, без «вул.».
            </p>
          )}
          {streets && streets.length > 0 && (
            <div className="pick-list">
              {streets.map((s) => (
                <button className="pick" type="button" key={s.id} onClick={() => setStreet(s)}>
                  {s.name}
                </button>
              ))}
            </div>
          )}
        </>
      )}

      {street && !house && (
        <>
          <label className="field-label">
            <span className="small-label">Номер будинку</span>
            <input
              className="field"
              type="search"
              enterKeyHint="search"
              placeholder="Наприклад, 12А"
              value={houseText}
              maxLength={20}
              onChange={(e) => setHouseText(e.target.value)}
              // biome-ignore lint/a11y/noAutofocus: the next field of the address
              autoFocus
            />
          </label>
          {houses?.length === 0 && (
            <p className="muted hub-note">
              Такого номера не знайшли. Спробуйте інакше: «12А», «5/7».
            </p>
          )}
          {houses && houses.length >= FIRST_HOUSES && !houseText.trim() && (
            <p className="muted hub-note">Це не всі будинки. Не бачите свій — введіть номер.</p>
          )}
          {houses && houses.length > 0 && (
            <div className="pick-list houses">
              {houses.map((h) => (
                <button className="pick" type="button" key={h.id} onClick={() => setHouse(h)}>
                  {h.name}
                </button>
              ))}
            </div>
          )}
        </>
      )}
      <p className="sr-only" aria-live="polite">
        {status}
      </p>
      {(failed || otherFailed) && (
        <p className="warn-line" role="alert">
          Пошук адрес зараз не відповідає. Спробуйте трохи згодом.
        </p>
      )}
    </section>
  );
}

/** Runs `job` after `ms` unless the effect is cleaned up first; returns the cleanup. */
export function debounced(
  ms: number,
  job: (signal: AbortSignal) => Promise<unknown>,
  onFailed: (failed: boolean) => void,
): () => void {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => {
    job(ctrl.signal).catch((e: unknown) => {
      if (ctrl.signal.aborted) return;
      console.error(e);
      onFailed(true);
    });
  }, ms);
  return () => {
    window.clearTimeout(timer);
    ctrl.abort();
  };
}
