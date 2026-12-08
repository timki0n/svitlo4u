cmake_minimum_required(VERSION 3.16)

# Builds from one tree (README → Builds):
#   production — the default: what the hubs in other people's homes run;
#   debug      — `idf.py -B build-debug -DHUB_BUILD=debug build`: the hub kept at the bench, with the
#                radio's counters in its journal, the console's tools and verbose logs;
#   protected  — the production one locked (HUB_SECURE below).
# Each has its own project name inside the image and says its build in the reports (main/hub.h
# HUB_BUILD), so a hub only ever takes an update of its own kind.
set(HUB_BUILD "prod" CACHE STRING "prod or debug")
if(HUB_BUILD STREQUAL "debug")
    set(SDKCONFIG_DEFAULTS
        "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults;${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults.debug")
    set(SDKCONFIG "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.debug")
    set(HUB_PROJECT svitlo4u_hub_debug)
elseif(HUB_BUILD STREQUAL "prod")
    set(HUB_PROJECT svitlo4u_hub)
else()
    message(FATAL_ERROR "HUB_BUILD must be prod or debug, not ${HUB_BUILD}")
endif()

# The protected production build (README → Protection): Secure Boot, flash encryption, encrypted
# settings. `on` is for a chip whose fuses are burnt for it — it cannot be undone; `rehearsal` plays
# the same through with the fuses kept in flash.
#   idf.py -B build-secure -DHUB_SECURE=on build
#   idf.py -B build-rehearsal -DHUB_SECURE=rehearsal build
set(HUB_SECURE "off" CACHE STRING "off, on or rehearsal")
if(NOT HUB_SECURE STREQUAL "off")
    if(NOT HUB_BUILD STREQUAL "prod")
        message(FATAL_ERROR "HUB_SECURE is for the production build only")
    endif()
    set(SDKCONFIG_DEFAULTS
        "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults;${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults.secure")
    if(HUB_SECURE STREQUAL "rehearsal")
        list(APPEND SDKCONFIG_DEFAULTS "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.defaults.rehearsal")
    elseif(NOT HUB_SECURE STREQUAL "on")
        message(FATAL_ERROR "HUB_SECURE must be off, on or rehearsal, not ${HUB_SECURE}")
    endif()
    set(SDKCONFIG "${CMAKE_CURRENT_LIST_DIR}/sdkconfig.${HUB_SECURE}")
    # Its own project name: an open hub never takes a protected image (it would not start: another
    # partition table, encrypted settings), nor a locked one an open image.
    if(HUB_SECURE STREQUAL "rehearsal")
        set(HUB_PROJECT svitlo4u_hub_rehearsal)
    else()
        set(HUB_PROJECT svitlo4u_hub_secure)
    endif()
endif()

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(${HUB_PROJECT})
