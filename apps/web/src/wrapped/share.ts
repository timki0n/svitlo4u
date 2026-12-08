/**
 * Sharing «Світловий рік»: the system's share sheet with the picture where it takes files, without
 * it where not, else the link goes to the clipboard. The picture is fetched ahead (a share sheet
 * opens only straight from a tap).
 */

export type ShareOutcome = "shared" | "copied" | "cancelled" | "failed";

export type Shareable = {
  /** The year's page: its link preview carries the picture. */
  url: string;
  text: string;
  /** The picture, fetched ahead; null: none. */
  file: File | null;
};

type ShareNavigator = Navigator & {
  share?: (data: ShareData) => Promise<void>;
  canShare?: (data: ShareData) => boolean;
};

/** The picture for sharing, or null: the core has none (no renderer) or it failed. */
export async function fetchPicture(src: string, name: string): Promise<File | null> {
  try {
    const response = await fetch(src);
    if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) return null;
    return new File([await response.blob()], name, { type: "image/png" });
  } catch {
    return null;
  }
}

const aborted = (error: unknown) => error instanceof DOMException && error.name === "AbortError";

export async function shareYear({ url, text, file }: Shareable): Promise<ShareOutcome> {
  const nav = navigator as ShareNavigator;
  const message = `${text} ${url}`;
  if (nav.share) {
    try {
      if (file && nav.canShare?.({ files: [file] })) {
        // Apps that take the picture often drop a separate url: it goes in the text.
        await nav.share({ files: [file], text: message });
      } else {
        await nav.share({ text, url });
      }
      return "shared";
    } catch (error) {
      if (aborted(error)) return "cancelled";
    }
  }
  try {
    await navigator.clipboard.writeText(message);
    return "copied";
  } catch {
    return "failed";
  }
}
