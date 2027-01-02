file(GLOB srcs "*.c")
idf_component_register(SRCS ${srcs} INCLUDE_DIRS "." PRIV_REQUIRES espressif__cjson espressif__libsodium)
