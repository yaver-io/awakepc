file(STRINGS "${CMAKE_SOURCE_DIR}/VERSION.awakepc" FW_VERSION LIMIT_COUNT 1)
idf_component_register(
    SRCS "main.c" "pc.c" "net.c" "server.c" "update.c" "boot_cores.c"
    INCLUDE_DIRS "."
    REQUIRES boxcore espressif__cjson espressif__libsodium espressif__esp_websocket_client espressif__iot_usbh_ecm
             espressif__iot_eth espressif__mdns usb kvm_config kvm_net kvm_hid kvm_atx kvm_webrtc kvm_display kvm_log
             kvm_media video_pipeline esp_http_server esp_http_client esp-tls mbedtls esp_netif esp_event esp_eth
             esp_wifi app_update esp_partition nvs_flash esp_timer esp_driver_gpio console)
target_compile_definitions(${COMPONENT_LIB} PRIVATE FW_VERSION=${FW_VERSION})
# boot_cores.c is ESP-KVM's: it keeps core 1 stopped while core 0 makes the first tasks.
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_startup_start_app"
                      "-Wl,--wrap=xPortStartScheduler" "-u __wrap_esp_startup_start_app")
