import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HubReportEvent } from "../adapters/hub.ts";
import { ManualClock } from "../runtime/clock.ts";
import {
  checkHubImage,
  compareVersions,
  FirmwareService,
  inspectHubImage,
  loadFirmwareConfig,
  pickHubFirmware,
} from "./firmware.ts";
import { fakeHubImage } from "./firmware-fixture.ts";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

function report(over: Partial<HubReportEvent> = {}): HubReportEvent {
  return {
    siteId: "hub-test",
    deviceId: "hub-2a4c11",
    t: 0,
    boot: "b1",
    seq: 3,
    up: 100,
    rst: "sw",
    why: null,
    fw: "0.2.0",
    build: "prod",
    paired: true,
    mains: "on",
    mainsSince: 10,
    voltage: 228,
    rssi: -60,
    linkGaps: 0,
    longestGap: 0,
    alertDelay: 8,
    zbChannel: null,
    radio: null,
    rssiAvg: -55,
    wifi: null,
    events: [],
    silences: [],
    ota: { state: "idle", version: null, error: null, rejected: null },
    remote: "127.0.0.1",
    ...over,
  };
}

describe("hub firmware images", () => {
  it("reads the version, project and chip from the image", () => {
    expect(inspectHubImage(fakeHubImage("0.2.1"))).toEqual({
      chip: 13,
      version: "0.2.1",
      project: "svitlo4u_hub",
    });
    expect(inspectHubImage(Buffer.alloc(4096))).toBeNull();
  });

  it("accepts only an ESP32-C6 svitlo4u_hub image of the expected version", () => {
    expect(checkHubImage(fakeHubImage("0.2.1"), "0.2.1")).toBeNull();
    expect(checkHubImage(fakeHubImage("0.2.0"), "0.2.1")).toMatch(/version/);
    expect(checkHubImage(fakeHubImage("0.2.1", { chip: 5 }), "0.2.1")).toMatch(/chip/);
    expect(checkHubImage(fakeHubImage("0.2.1", { project: "other" }), "0.2.1")).toMatch(/project/);
    expect(checkHubImage(fakeHubImage("0.2.1", { size: 0x1d0001 }), "0.2.1")).toMatch(/big/);
  });

  it("compares versions numerically", () => {
    expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(["0.2.10", "0.2.9", "1.0.0"].sort(compareVersions)).toEqual([
      "0.2.9",
      "0.2.10",
      "1.0.0",
    ]);
  });
});

describe("which firmware a hub gets", () => {
  const available = ["0.2.0", "0.2.1", "0.3.0"];

  it("latest: the newest, upgrades only", () => {
    expect(pickHubFirmware("latest", "0.2.0", available, null)).toBe("0.3.0");
    expect(pickHubFirmware("latest", "0.3.0", available, null)).toBeNull();
    expect(pickHubFirmware("latest", "0.4.0", available, null)).toBeNull();
    expect(pickHubFirmware("latest", null, available, null)).toBe("0.3.0");
  });

  it("never a version the hub rolled back", () => {
    expect(pickHubFirmware("latest", "0.2.0", available, "0.3.0")).toBe("0.2.1");
    expect(pickHubFirmware("0.3.0", "0.2.0", available, "0.3.0")).toBeNull();
  });

  it("a pin also downgrades; off is off", () => {
    expect(pickHubFirmware("0.2.0", "0.3.0", available, null)).toBe("0.2.0");
    expect(pickHubFirmware("0.2.0", "0.2.0", available, null)).toBeNull();
    expect(pickHubFirmware("0.9.0", "0.2.0", available, null)).toBeNull();
    expect(pickHubFirmware("off", "0.1.0", available, null)).toBeNull();
  });

  it("test releases reach only the hubs on test, or the one pinned to them", () => {
    const test = ["0.3.1"];
    expect(pickHubFirmware("latest", "0.3.0", available, null, test)).toBeNull();
    expect(pickHubFirmware("test", "0.3.0", available, null, test)).toBe("0.3.1");
    expect(pickHubFirmware("test", "0.2.0", available, null, test)).toBe("0.3.1");
    expect(pickHubFirmware("0.3.1", "0.2.0", available, null, test)).toBe("0.3.1");
    // a test release that went wrong: rolled back, never again; the stable one stays
    expect(pickHubFirmware("test", "0.3.0", available, "0.3.1", test)).toBeNull();
    // back on stable from a newer test release: no downgrade by itself
    expect(pickHubFirmware("latest", "0.3.1", available, null, test)).toBeNull();
    expect(pickHubFirmware("nonsense", "0.2.0", available, null, test)).toBeNull();
  });
});

describe("FirmwareService", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "svitlo-fw-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const good = fakeHubImage("0.2.1");
  const mislabeled = fakeHubImage("0.2.2");
  const asset = (tag: string, data: Buffer, digest = sha(data)) => ({
    name: "svitlo4u_hub.bin",
    size: data.length,
    digest: `sha256:${digest}`,
    browser_download_url: `https://github.com/o/r/releases/download/${tag}/svitlo4u_hub.bin`,
  });
  const releases = [
    {
      tag_name: "hub-v0.2.1",
      draft: false,
      prerelease: false,
      assets: [asset("hub-v0.2.1", good)],
    },
    // the image inside says 0.2.2
    {
      tag_name: "hub-v0.2.3",
      draft: false,
      prerelease: false,
      assets: [asset("hub-v0.2.3", mislabeled)],
    },
    // bytes differ from the digest
    {
      tag_name: "hub-v0.2.4",
      draft: false,
      prerelease: false,
      assets: [asset("hub-v0.2.4", fakeHubImage("0.2.4"), "0".repeat(64))],
    },
    { tag_name: "hub-v0.9.0", draft: false, prerelease: true, assets: [asset("hub-v0.9.0", good)] },
    { tag_name: "v1.0.0", draft: false, prerelease: false, assets: [] },
  ];

  function network() {
    const calls: string[] = [];
    const r2 = new Map<string, Buffer>();
    const fetch = async (request: Request): Promise<Response> => {
      calls.push(`${request.method} ${request.url}`);
      const url = new URL(request.url);
      if (url.host === "api.github.com") return Response.json(releases);
      if (url.host === "github.com") {
        const tag = url.pathname.split("/")[5];
        const data = {
          "hub-v0.2.1": good,
          "hub-v0.2.3": mislabeled,
          "hub-v0.2.4": fakeHubImage("0.2.4"),
          // a test release whose image says 0.2.1
          "hub-v0.9.0": good,
        }[tag as string];
        return data ? new Response(new Uint8Array(data)) : new Response("", { status: 404 });
      }
      if (url.host === "acc.r2.cloudflarestorage.com") {
        expect(request.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
        if (request.method === "HEAD") {
          const object = r2.get(url.pathname);
          return new Response(null, {
            status: object ? 200 : 404,
            headers: object ? { "content-length": String(object.length) } : {},
          });
        }
        if (request.method === "PUT") {
          r2.set(url.pathname, Buffer.from(await request.arrayBuffer()));
          return new Response("", { status: 200 });
        }
      }
      return new Response("", { status: 500 });
    };
    return { calls, r2, fetch };
  }

  const s3 = {
    endpoint: "https://acc.r2.cloudflarestorage.com",
    bucket: "backups",
    accessKeyId: "key",
    secretAccessKey: "secret",
    prefix: "svitlo4u/",
  };

  it("mirrors good releases into the cache and R2, offers presigned URLs", async () => {
    const net = network();
    const service = new FirmwareService({
      config: { dir, repo: "o/r", s3 },
      clock: new ManualClock(Date.UTC(2026, 10, 15)),
      fetch: net.fetch,
    });
    await service.refresh();
    expect(service.status.error).toBeNull();
    expect(service.versions()).toEqual(["0.2.1"]);
    expect(existsSync(join(dir, "hub-0.2.1.bin"))).toBe(true);
    expect([...net.r2.keys()]).toEqual(["/backups/svitlo4u/firmware/hub/svitlo4u_hub-0.2.1.bin"]);
    expect(net.r2.get("/backups/svitlo4u/firmware/hub/svitlo4u_hub-0.2.1.bin")?.equals(good)).toBe(
      true,
    );

    const offer = await service.offer("latest", report());
    expect(offer).toMatchObject({ version: "0.2.1", size: good.length, sha256: sha(good) });
    const url = new URL(offer?.url as string);
    expect(url.origin + url.pathname).toBe(
      "https://acc.r2.cloudflarestorage.com/backups/svitlo4u/firmware/hub/svitlo4u_hub-0.2.1.bin",
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe("900");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);

    // Nothing is fetched twice: neither the mirrored release nor the ones that failed the checks.
    const before = net.calls.length;
    await service.refresh();
    expect(net.calls.slice(before)).toEqual([
      "GET https://api.github.com/repos/o/r/releases?per_page=30",
    ]);
  });

  it("without R2 the hub downloads from the core; images put by hand count", async () => {
    writeFileSync(join(dir, "hub-0.3.0.bin"), fakeHubImage("0.3.0"));
    writeFileSync(join(dir, "hub-0.4.0.bin"), fakeHubImage("0.3.9")); // lies about its version
    const service = new FirmwareService({
      config: { dir, repo: null, s3: null },
      clock: new ManualClock(0),
    });
    service.scan();
    expect(service.versions()).toEqual(["0.3.0"]);
    expect((await service.offer("latest", report()))?.url).toBe("/iot/hub/firmware/hub-0.3.0.bin");
  });

  it("each hub is offered its own build: the debug one never reaches a production hub", async () => {
    const debug = (version: string) => fakeHubImage(version, { project: "svitlo4u_hub_debug" });
    writeFileSync(join(dir, "hub-0.3.0.bin"), fakeHubImage("0.3.0"));
    writeFileSync(join(dir, "hub-debug-0.3.0.bin"), debug("0.3.0"));
    writeFileSync(join(dir, "hub-debug-0.3.1.bin"), debug("0.3.1"));
    writeFileSync(join(dir, "hub-debug-0.3.2.bin"), fakeHubImage("0.3.2")); // a production image
    writeFileSync(join(dir, "hub-0.3.3.bin"), debug("0.3.3")); // a debug image under a production name
    const service = new FirmwareService({
      config: { dir, repo: null, s3: null },
      clock: new ManualClock(0),
    });
    service.scan();
    expect(service.versions()).toEqual(["0.3.0"]);
    expect(service.versions("debug")).toEqual(["0.3.0", "0.3.1"]);
    expect((await service.offer("latest", report()))?.url).toBe("/iot/hub/firmware/hub-0.3.0.bin");
    expect(await service.offer("latest", report({ fw: "0.3.0" }))).toBeNull();
    expect((await service.offer("latest", report({ build: "debug", fw: "0.3.0" })))?.url).toBe(
      "/iot/hub/firmware/hub-debug-0.3.1.bin",
    );
    expect(service.image("0.3.1")).toBeUndefined();
    expect(service.image("0.3.1", "debug")?.size).toBe(4096);
  });

  it("a release gives both builds; each lands under its own name", async () => {
    const prod = fakeHubImage("0.5.0");
    const debug = fakeHubImage("0.5.0", { project: "svitlo4u_hub_debug" });
    const release = {
      tag_name: "hub-v0.5.0",
      draft: false,
      prerelease: false,
      assets: [
        {
          name: "svitlo4u_hub.bin",
          size: prod.length,
          digest: `sha256:${sha(prod)}`,
          browser_download_url:
            "https://github.com/o/r/releases/download/hub-v0.5.0/svitlo4u_hub.bin",
        },
        {
          name: "svitlo4u_hub_debug.bin",
          size: debug.length,
          digest: `sha256:${sha(debug)}`,
          browser_download_url:
            "https://github.com/o/r/releases/download/hub-v0.5.0/svitlo4u_hub_debug.bin",
        },
      ],
    };
    const service = new FirmwareService({
      config: { dir, repo: "o/r", s3: null },
      clock: new ManualClock(0),
      fetch: async (request: Request) => {
        const url = new URL(request.url);
        if (url.host === "api.github.com") return Response.json([release]);
        const data = url.pathname.endsWith("_debug.bin") ? debug : prod;
        return new Response(new Uint8Array(data));
      },
    });
    await service.refresh();
    expect(service.status.error).toBeNull();
    expect([service.versions(), service.versions("debug")]).toEqual([["0.5.0"], ["0.5.0"]]);
    expect(existsSync(join(dir, "hub-0.5.0.bin"))).toBe(true);
    expect(existsSync(join(dir, "hub-debug-0.5.0.bin"))).toBe(true);
    expect(service.image("0.5.0", "debug")?.sha256).toBe(sha(debug));
  });

  it("a test release reaches the hubs on test first; made stable, every hub", async () => {
    const image = fakeHubImage("0.6.0");
    const release = {
      tag_name: "hub-v0.6.0",
      draft: false,
      prerelease: true,
      assets: [
        {
          name: "svitlo4u_hub.bin",
          size: image.length,
          digest: `sha256:${sha(image)}`,
          browser_download_url:
            "https://github.com/o/r/releases/download/hub-v0.6.0/svitlo4u_hub.bin",
        },
      ],
    };
    const downloads: string[] = [];
    const deps = {
      config: { dir, repo: "o/r", s3: null },
      clock: new ManualClock(0),
      fetch: async (request: Request) => {
        if (new URL(request.url).host === "api.github.com") return Response.json([release]);
        downloads.push(request.url);
        return new Response(new Uint8Array(image));
      },
    };
    const service = new FirmwareService(deps);
    await service.refresh();
    expect(service.status.error).toBeNull();
    expect([service.versions("prod", "stable"), service.versions("prod", "test")]).toEqual([
      [],
      ["0.6.0"],
    ]);
    // In the cache it says so: a restart knows it before GitHub is asked again.
    expect(existsSync(join(dir, "hub-0.6.0.test.bin"))).toBe(true);
    const old = report({ fw: "0.5.0" });
    expect(await service.offer("latest", old)).toBeNull();
    expect((await service.offer("test", old))?.url).toBe("/iot/hub/firmware/hub-0.6.0.test.bin");
    expect((await service.offer("0.6.0", old))?.version).toBe("0.6.0");

    const restarted = new FirmwareService(deps);
    restarted.scan();
    expect(restarted.versions("prod", "test")).toEqual(["0.6.0"]);
    expect(await restarted.offer("latest", old)).toBeNull();

    // Made stable on GitHub: the core renames it and every hub gets it — nothing downloaded again.
    release.prerelease = false;
    await service.refresh();
    expect(existsSync(join(dir, "hub-0.6.0.test.bin"))).toBe(false);
    expect(existsSync(join(dir, "hub-0.6.0.bin"))).toBe(true);
    expect((await service.offer("latest", old))?.url).toBe("/iot/hub/firmware/hub-0.6.0.bin");
    expect(downloads).toHaveLength(1);
  });

  it("the protected builds have their own images; a build the core does not know gets none", async () => {
    writeFileSync(
      join(dir, "hub-rehearsal-0.3.0.bin"),
      fakeHubImage("0.3.0", { project: "svitlo4u_hub_rehearsal" }),
    );
    writeFileSync(join(dir, "hub-secure-0.3.0.bin"), fakeHubImage("0.3.0")); // an open image
    writeFileSync(join(dir, "hub-0.3.0.bin"), fakeHubImage("0.3.0"));
    const service = new FirmwareService({
      config: { dir, repo: null, s3: null },
      clock: new ManualClock(0),
    });
    service.scan();
    expect(service.versions("rehearsal")).toEqual(["0.3.0"]);
    expect(service.versions("secure")).toEqual([]);
    expect((await service.offer("latest", report({ build: "rehearsal", fw: "0.2.0" })))?.url).toBe(
      "/iot/hub/firmware/hub-rehearsal-0.3.0.bin",
    );
    expect(await service.offer("latest", report({ build: "secure", fw: "0.2.0" }))).toBeNull();
    expect(await service.offer("latest", report({ build: null, fw: "0.2.0" }))).toBeNull();
  });

  it("offers only when the hub can update and nothing would be blurred by the restart", async () => {
    writeFileSync(join(dir, "hub-0.3.0.bin"), fakeHubImage("0.3.0"));
    const service = new FirmwareService({
      config: { dir, repo: null, s3: null },
      clock: new ManualClock(0),
    });
    service.scan();
    const idle = { state: "idle", version: null, error: null, rejected: null } as const;
    expect(await service.offer("latest", report())).not.toBeNull();
    expect(await service.offer("latest", report({ ota: null }))).toBeNull(); // firmware without updates
    expect(await service.offer("latest", report({ mains: "off" }))).toBeNull();
    expect(await service.offer("latest", report({ events: [{ up: 90, mains: "on" }] }))).toBeNull();
    expect(
      await service.offer(
        "latest",
        report({ ota: { ...idle, state: "downloading", version: "0.3.0" } }),
      ),
    ).toBeNull();
    expect(
      await service.offer("latest", report({ ota: { ...idle, rejected: "0.3.0" } })),
    ).toBeNull();
    expect(await service.offer("off", report())).toBeNull();
    // a failed attempt is offered again (the hub itself waits before retrying)
    expect(
      await service.offer(
        "latest",
        report({ ota: { ...idle, state: "failed", version: "0.3.0", error: "read" } }),
      ),
    ).not.toBeNull();
  });

  it("config: the cache next to the database, this repository by default", () => {
    expect(loadFirmwareConfig({}, "/data/svitlo4u.db", null)).toEqual({
      dir: join("/data", "firmware"),
      repo: "timki0n/svitlo4u",
      s3: null,
    });
    expect(loadFirmwareConfig({ FIRMWARE_REPO: "off" }, "/data/x.db", null)?.repo).toBeNull();
    expect(loadFirmwareConfig({}, ":memory:", null)).toBeNull();
    expect(() => loadFirmwareConfig({ FIRMWARE_REPO: "x" }, "/data/x.db", null)).toThrow(
      /owner\/name/,
    );
  });
});
