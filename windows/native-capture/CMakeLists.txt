cmake_minimum_required(VERSION 3.20)
project(UuNativeCapture LANGUAGES CXX)

if(NOT WIN32 OR NOT MSVC OR NOT CMAKE_SIZEOF_VOID_P EQUAL 8)
  message(FATAL_ERROR "Use the MSVC x64 toolchain with Windows SDK 10.0.26100.0.")
endif()

add_executable(uu-native-capture main.cpp hdr-to-sdr.cpp)
target_compile_features(uu-native-capture PRIVATE cxx_std_17)
target_compile_definitions(uu-native-capture PRIVATE WIN32_LEAN_AND_MEAN NOMINMAX UNICODE _UNICODE)
target_compile_options(uu-native-capture PRIVATE /W4 /EHsc)
target_link_libraries(uu-native-capture PRIVATE d3d11 d3dcompiler dxgi windowsapp gdi32 user32 winmm)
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
