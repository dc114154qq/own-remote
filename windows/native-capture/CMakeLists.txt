cmake_minimum_required(VERSION 3.20)
project(UuNativeCapture LANGUAGES CXX)

if(NOT WIN32 OR NOT MSVC OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "Use the MSVC x64 toolchain with Windows SDK 10.0.26100.0.")
endif()

# Only the public API header is needed. The Windows driver supplies the runtime.
set(NV_HEADER "${CMAKE_CURRENT_BINARY_DIR}/nvEncodeAPI.h")
set(NV_SHA "4677a397e3ec5300a6b38bf49cba42bb63a922ab26f24bc63a05ed08857cba16")
if(NOT EXISTS "${NV_HEADER}")
  file(DOWNLOAD "https://raw.githubusercontent.com/FFmpeg/nv-codec-headers/n12.2.72.0/include/ffnvcodec/nvEncodeAPI.h"
    "${NV_HEADER}.part" EXPECTED_HASH "SHA256=${NV_SHA}" TLS_VERIFY ON TIMEOUT 45)
  file(RENAME "${NV_HEADER}.part" "${NV_HEADER}")
endif()
file(SHA256 "${NV_HEADER}" NV_HASH)
if(NOT NV_HASH STREQUAL NV_SHA)
  message(FATAL_ERROR "Unexpected nvEncodeAPI.h digest")
endif()

add_executable(uu-native-capture main.cpp nv-encoder.cpp hdr-encoder.cpp hdr-to-sdr.cpp yuv-readback.cpp)
target_compile_features(uu-native-capture PRIVATE cxx_std_17)
target_compile_definitions(uu-native-capture PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
target_compile_options(uu-native-capture PRIVATE /W4 /EHsc)
target_link_libraries(uu-native-capture PRIVATE d3d11 d3dcompiler dxgi windowsapp gdi32 user32 winmm mfplat mfuuid mf)
set_property(TARGET uu-native-capture PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

enable_testing()
add_executable(capture-frame-pacer-test EXCLUDE_FROM_ALL frame-pacer.test.cpp)
target_compile_features(capture-frame-pacer-test PRIVATE cxx_std_17)
target_compile_options(capture-frame-pacer-test PRIVATE /W4)
add_test(NAME capture-frame-pacer COMMAND capture-frame-pacer-test)
add_executable(capture-hdr-to-sdr-test EXCLUDE_FROM_ALL hdr-to-sdr.test.cpp hdr-to-sdr.cpp)
target_compile_features(capture-hdr-to-sdr-test PRIVATE cxx_std_17)
target_compile_definitions(capture-hdr-to-sdr-test PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
target_compile_options(capture-hdr-to-sdr-test PRIVATE /W4 /EHsc)
target_link_libraries(capture-hdr-to-sdr-test PRIVATE d3d11 d3dcompiler windowsapp user32)
add_test(NAME capture-hdr-to-sdr COMMAND capture-hdr-to-sdr-test)

# C++/WinRT ships with the Windows SDK. Visual Studio's generator chooses the SDK version.
if(CMAKE_VS_WINDOWS_TARGET_PLATFORM_VERSION)
  get_filename_component(WINDOWS_SDK_ROOT "[HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows Kits\\Installed Roots;KitsRoot10]" ABSOLUTE)
  target_include_directories(uu-native-capture PRIVATE
    "${WINDOWS_SDK_ROOT}/Include/${CMAKE_VS_WINDOWS_TARGET_PLATFORM_VERSION}/cppwinrt")
  target_include_directories(capture-hdr-to-sdr-test PRIVATE
    "${WINDOWS_SDK_ROOT}/Include/${CMAKE_VS_WINDOWS_TARGET_PLATFORM_VERSION}/cppwinrt")
endif()

find_program(FXC_EXECUTABLE fxc.exe HINTS "${WINDOWS_SDK_ROOT}/bin/${CMAKE_VS_WINDOWS_TARGET_PLATFORM_VERSION}/x64" REQUIRED)
set(YUV_SHADER "${CMAKE_CURRENT_SOURCE_DIR}/yuv-readback.hlsl")
set(YUV_VERTEX "${CMAKE_CURRENT_BINARY_DIR}/yuv-readback-vertex.h")
set(YUV_PIXEL "${CMAKE_CURRENT_BINARY_DIR}/yuv-readback-pixel.h")
set(YUV_HDR_PIXEL "${CMAKE_CURRENT_BINARY_DIR}/yuv-readback-hdr-pixel.h")
add_custom_command(OUTPUT "${YUV_VERTEX}" "${YUV_PIXEL}" "${YUV_HDR_PIXEL}"
  COMMAND "${FXC_EXECUTABLE}" /nologo /T vs_4_0 /E Position /Fh "${YUV_VERTEX}" /Vn YuvVertexShader "${YUV_SHADER}"
  COMMAND "${FXC_EXECUTABLE}" /nologo /T ps_4_0 /E Convert /Fh "${YUV_PIXEL}" /Vn YuvPixelShader "${YUV_SHADER}"
  COMMAND "${FXC_EXECUTABLE}" /nologo /T ps_4_0 /E ConvertHdr /Fh "${YUV_HDR_PIXEL}" /Vn YuvHdrPixelShader "${YUV_SHADER}"
  DEPENDS "${YUV_SHADER}" VERBATIM)
set(YUV_PLANES)
foreach(ENTRY HdrLuma HdrChroma SdrLuma SdrChroma)
  set(HEADER "${CMAKE_CURRENT_BINARY_DIR}/${ENTRY}.h")
  add_custom_command(OUTPUT "${HEADER}"
    COMMAND "${FXC_EXECUTABLE}" /nologo /T ps_4_0 /E "${ENTRY}" /Fh "${HEADER}" /Vn "${ENTRY}Shader" "${YUV_SHADER}"
    DEPENDS "${YUV_SHADER}" VERBATIM)
  list(APPEND YUV_PLANES "${HEADER}")
endforeach()
add_custom_target(capture-yuv-shaders DEPENDS ${YUV_PLANES} "${YUV_VERTEX}" "${YUV_PIXEL}" "${YUV_HDR_PIXEL}")
add_dependencies(uu-native-capture capture-yuv-shaders)
target_include_directories(uu-native-capture PRIVATE "${CMAKE_CURRENT_BINARY_DIR}")

add_executable(capture-hdr-readback-test EXCLUDE_FROM_ALL yuv-readback.test.cpp yuv-readback.cpp)
target_compile_features(capture-hdr-readback-test PRIVATE cxx_std_17)
target_compile_definitions(capture-hdr-readback-test PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX)
target_compile_options(capture-hdr-readback-test PRIVATE /W4 /EHsc)
target_link_libraries(capture-hdr-readback-test PRIVATE d3d11 windowsapp)
target_include_directories(capture-hdr-readback-test PRIVATE "${CMAKE_CURRENT_BINARY_DIR}"
  "${WINDOWS_SDK_ROOT}/Include/${CMAKE_VS_WINDOWS_TARGET_PLATFORM_VERSION}/cppwinrt")
add_dependencies(capture-hdr-readback-test capture-yuv-shaders)
add_test(NAME capture-hdr-readback COMMAND capture-hdr-readback-test)
