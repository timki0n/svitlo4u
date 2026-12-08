// svitlo4u hub: a Zigbee coordinator with one smart plug that tells the svitlo4u core when the mains
// goes and comes back. Meant to sit on the router's UPS. Protocol: docs/hub-protocol.md.
//
// Two modes, switched by a restart (hub_restart_into): setup (access point «Svitlo4U-XXXX» with
// the setup page, no Zigbee) and normal (home Wi-Fi + Zigbee + reports).
// BOOT button: a short press opens Zigbee pairing for 180 s, holding it 5 s restarts into setup.
// A start that ends with no plug — no Zigbee network in 3 minutes, or the search found none — goes
// back to the setup page by itself (zb.c).
// Light: the WS2812 behind the clear mark in the case's lid (mark_color below, README → Use).
#include <stdio.h>
#include <string.h>

#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "hub.h"
#include "led_strip.h"
#include "nvs_flash.h"

static const char *TAG = "hub";

#define STATUS_LED GPIO_NUM_15
#define RGB_LED GPIO_NUM_8
#define BOOT_BUTTON GPIO_NUM_9
#define LONG_PRESS_MS 5000

uint32_t hub_ms(void) { return (uint32_t)(esp_timer_get_time() / 1000); }
double hub_up(void) { return esp_timer_get_time() / 1e6; }

const char *hub_reset_reason(void) {
    switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_SW: return "sw";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: return "wdt";
    case ESP_RST_EXT: return "ext";
    case ESP_RST_USB: return "usb";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    case ESP_RST_UNKNOWN: return "unknown";
    default: return "other";
    }
}

static led_strip_handle_t rgb;

typedef struct {
    uint8_t r, g, b;
} color_t;

static void rgb_set(color_t c) {
    if (!rgb) return;
    led_strip_set_pixel(rgb, 0, c.r, c.g, c.b);
    led_strip_refresh(rgb);
}

// The mark on the case's lid is svitlo4u's: a roof over a lit window, cut through and filled with
// clear plastic, the WS2812 under it. Steady while all is well, blinking while someone is needed:
// - the light is on: the window lit, svitlo4u's orange; the light is off: a dim blue (the hub is up
//   on its UPS); not known yet (the start, the plug not heard): a dim warm white;
// - being set up, warm white: slow blinking while the setup page is open, fast while the hub looks
//   for the plug (the setup page says so);
// - red blinking: the hub cannot do its job — no identity, no plug, the server refuses it, or no
//   answer from the server for 2 minutes (Wi-Fi, the router, the internet).
// The board's blue LED stays dark: in the case it sits under the button's spring and would only
// tint the mark.
static const color_t LIGHT_ON = {26, 9, 0};
static const color_t LIGHT_OFF = {1, 4, 12};
static const color_t UNSURE = {5, 4, 3};
static const color_t SETUP = {14, 11, 7};
static const color_t TROUBLE = {24, 0, 0};
static const color_t DARK = {0, 0, 0};
#define UNHEARD_MS 120000 // no answer from the server this long: something to fix

static color_t mark_color(uint32_t now) {
    plug_status_t p;
    zb_status(&p);
    if (net_portal_active()) return (now / 1000) % 2 ? DARK : SETUP;
    if (p.pairing_open) return (now / 200) % 2 ? DARK : SETUP;
    bool unheard = now - report_last_reply_ms() > UNHEARD_MS;
    if (!config_provisioned() || !p.paired || report_server_state() == SERVER_REJECTED || unheard)
        return (now / 500) % 2 ? DARK : TROUBLE;
    if (p.mains == MAINS_ON) return LIGHT_ON;
    if (p.mains == MAINS_OFF) return LIGHT_OFF;
    return UNSURE;
}

static void ui_task(void *arg) {
    uint32_t pressed_at = 0;
    bool long_done = false;
    color_t shown = UNSURE;
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(50));
        // Button: act on release (short) or after 5 s held (long).
        bool down = gpio_get_level(BOOT_BUTTON) == 0;
        uint32_t now = hub_ms();
        if (down && !pressed_at) {
            pressed_at = now;
            long_done = false;
        } else if (down && !long_done && now - pressed_at >= LONG_PRESS_MS) {
            long_done = true;
            ESP_LOGI(TAG, "long press: setup page");
            hub_restart_into(true, false);
        } else if (!down && pressed_at) {
            if (!long_done && now - pressed_at >= 50) {
                ESP_LOGI(TAG, "short press: pairing");
                zb_open_pairing();
            }
            pressed_at = 0;
        }

        color_t c = mark_color(now);
        if (memcmp(&c, &shown, sizeof c)) {
            rgb_set(c);
            shown = c;
        }
    }
}

void hub_restart_into(bool setup, bool pair) {
    config_set_next_boot(setup, pair);
    // Leaving a setup page a failed start opened: the next start tells the core what came before.
    const char *before = watch_last_restart();
    bool again = !setup && (!strcmp(before, HUB_WHY_NO_ZIGBEE) || !strcmp(before, HUB_WHY_NO_PLUG));
    char note[48];
    snprintf(note, sizeof(note), "%s%s%s", setup ? "setup page" : pair ? "pairing" : "back to work",
             again ? " after: " : "", again ? before : "");
    hub_note_restart(note); // unless said already
    ESP_LOGI(TAG, "restarting into the %s mode%s", setup ? "setup" : "normal", pair ? " with pairing" : "");
    vTaskDelay(pdMS_TO_TICKS(200));
    esp_restart();
}

void app_main(void) {
    esp_err_t err = nvs_flash_init();
    if (err == ESP_ERR_NVS_NO_FREE_PAGES || err == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        err = nvs_flash_init();
    }
    ESP_ERROR_CHECK(err);
    config_load();

    // The blue LED is dark for good (mark_color). The pin is let go rather than driven: dark however
    // the board wires the LED (to the ground or to 3.3 V), and no pull-up for it to glow through.
    gpio_reset_pin(STATUS_LED);
    gpio_set_direction(STATUS_LED, GPIO_MODE_DISABLE);
    gpio_set_pull_mode(STATUS_LED, GPIO_FLOATING);
    gpio_set_direction(BOOT_BUTTON, GPIO_MODE_INPUT);
    gpio_set_pull_mode(BOOT_BUTTON, GPIO_PULLUP_ONLY);
    led_strip_config_t strip = {
        .strip_gpio_num = RGB_LED,
        .max_leds = 1,
        .led_model = LED_MODEL_WS2812,
        // Red first: the LED on these SuperMini boards takes red and green the other way round
        // from a WS2812's GRB (with GRB the orange came out green, 2026-11-27).
        .color_component_format = LED_STRIP_COLOR_COMPONENT_FMT_RGB,
    };
    led_strip_rmt_config_t rmt = {.resolution_hz = 10 * 1000 * 1000};
    if (led_strip_new_rmt_device(&strip, &rmt, &rgb) != ESP_OK) rgb = NULL;
    rgb_set(UNSURE);

    // Setup mode when asked for, or when there is no home Wi-Fi to work with (hub_restart_into).
    bool setup = g_cfg.setup_mode || !g_cfg.ssid[0];
    ESP_LOGI(TAG, "hub %s, %s, reset %s, %s mode", hub_fw_version(), g_cfg.dev[0] ? g_cfg.dev : "not provisioned",
             hub_reset_reason(), setup ? "setup" : "normal");
    console_start();
    ota_init(setup);
    // Wi-Fi first: radio sharing has to be on before the 802.15.4 radio starts.
    net_start(setup);
    if (!setup) {
        if (g_cfg.pair_on_boot) config_set_next_boot(false, false); // pair once, not on every boot
        zb_start();
        report_start();
    }
    watch_start(!setup);
    xTaskCreate(ui_task, "ui", 4096, NULL, 3, NULL);
}
