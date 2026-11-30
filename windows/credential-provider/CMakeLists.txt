cmake_minimum_required(VERSION 3.22)
project(OwnRemoteCredential LANGUAGES CXX)

add_library(OwnRemoteCredential SHARED credential.cpp exports.def)
target_compile_features(OwnRemoteCredential PRIVATE cxx_std_17)
target_compile_definitions(OwnRemoteCredential PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(OwnRemoteCredential PRIVATE /W4 /permissive- /sdl)
set_target_properties(OwnRemoteCredential PROPERTIES MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
target_link_libraries(OwnRemoteCredential PRIVATE crypt32 ole32 advapi32 secur32 shlwapi uuid)
