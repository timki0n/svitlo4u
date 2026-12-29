import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { type MqttLike, type PlugEvent, startPlugAdapter, VOLTAGE_READ } from "./plug.ts";

class FakeMqtt extends EventEmitter {
  subscriptions: string[][] = [];
  published: [string, string][] = [];
  subscribe(topic: string | string[]) {
    this.subscriptions.push(Array.isArray(topic) ? topic : [topic]);
  }
  publish(topic: string, message: string) {
    this.published.push([topic, message]);
  }
  deliver(topic: string, payload: string) {
    this.emit("message", topic, Buffer.from(payload));
  }
}

function setup() {
  const client = new FakeMqtt();
  const events: PlugEvent[] = [];
  const remembered: string[] = [];
  const bridge: boolean[] = [];
  const adapter = startPlugAdapter({
    client: client as unknown as MqttLike,
    plugs: [{ id: "4u-plug", kind: "plug", zigbeeName: "4u-plug", siteId: "4u" }],
    onPlug: (e) => events.push(e),
    onRemembered: (siteId) => remembered.push(siteId),
    onBridgeState: (online) => bridge.push(online),
    now: () => 123,
  });
  return { client, events, remembered, bridge, adapter };
}

describe("plug adapter (zigbee2mqtt)", () => {
  it("subscribes on every connect", () => {
    const { client } = setup();
    client.emit("connect");
    client.emit("connect");
    expect(client.subscriptions).toEqual([
      ["zigbee2mqtt/4u-plug", "zigbee2mqtt/bridge/state"],
      ["zigbee2mqtt/4u-plug", "zigbee2mqtt/bridge/state"],
    ]);
  });

  it("every state message the plug caused is a plug event, with voltage when present", () => {
    const { client, events, remembered } = setup();
    client.deliver("zigbee2mqtt/4u-plug", '{"voltage":231,"state":"ON","linkquality":131}');
    // A link quality of 0 is one too: the plug was heard, if barely.
    client.deliver("zigbee2mqtt/4u-plug", '{"state":"OFF","linkquality":0}');
    expect(events).toEqual([
      { siteId: "4u", deviceId: "4u-plug", t: 123, voltage: 231 },
      { siteId: "4u", deviceId: "4u-plug", t: 123, voltage: null },
    ]);
    expect(remembered).toEqual([]);
  });

  it("a state zigbee2mqtt sends from memory is not the plug's word", () => {
    const { client, events, remembered } = setup();
    // 2026-12-30 00:25:08, zigbee2mqtt's start 12 h into an outage: the state from before it. No link
    // quality: it has heard nothing from the plug since its start.
    client.deliver(
      "zigbee2mqtt/4u-plug",
      '{"child_lock":"UNLOCK","countdown":0,"current":56,"energy":0.18,"indicator_mode":"on","power":1,"power_outage_memory":"on","state":"ON","voltage":185}',
    );
    expect(events).toEqual([]);
    expect(remembered).toEqual(["4u"]);
    // 2026-11-14 02:01:35, the light blinked for a moment: one message, the voltage as old, yet heard.
    client.deliver(
      "zigbee2mqtt/4u-plug",
      '{"child_lock":"UNLOCK","countdown":0,"current":33,"energy":0.14,"indicator_mode":"on","linkquality":222,"power":1,"power_outage_memory":"on","state":"ON","voltage":214}',
    );
    expect(events).toEqual([{ siteId: "4u", deviceId: "4u-plug", t: 123, voltage: 214 }]);
    expect(remembered).toEqual(["4u"]);
  });

  it("ignores other devices, availability topics and garbage", () => {
    const { client, events, remembered } = setup();
    client.deliver("zigbee2mqtt/other-plug", '{"voltage":230,"linkquality":131}');
    client.deliver("zigbee2mqtt/4u-plug/availability", '{"state":"online"}');
    client.deliver("zigbee2mqtt/4u-plug", "not json");
    client.deliver("zigbee2mqtt/4u-plug", "");
    client.deliver("zigbee2mqtt/4u-plug", "null");
    expect(events).toEqual([]);
    expect(remembered).toEqual([]);
  });

  it("reports bridge online/offline (plain and JSON payloads)", () => {
    const { client, bridge } = setup();
    client.deliver("zigbee2mqtt/bridge/state", '{"state":"online"}');
    client.deliver("zigbee2mqtt/bridge/state", "offline");
    client.deliver("zigbee2mqtt/bridge/state", "{broken");
    expect(bridge).toEqual([true, false]);
  });

  it("probe reads rmsVoltage through /set; unknown site is a no-op", () => {
    const { client, adapter } = setup();
    expect(adapter.probe("4u")).toBe(true);
    expect(adapter.probe("g6")).toBe(false);
    expect(client.published).toEqual([["zigbee2mqtt/4u-plug/set", VOLTAGE_READ]]);
    expect(JSON.parse(VOLTAGE_READ)).toEqual({
      read: { cluster: "haElectricalMeasurement", attributes: ["rmsVoltage"] },
    });
  });
});
