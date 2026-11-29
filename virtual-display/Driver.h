#pragma once

#define NOMINMAX
#include <windows.h>
#include <bugcodes.h>
#include <wudfwdm.h>
#include <wdf.h>
#include <iddcx.h>

#include <dxgi1_5.h>
#include <d3d11_2.h>
#include <avrt.h>
#include <wrl.h>

#include <array>
#include <memory>
#include <mutex>

#include "MonitorEdid.h"

namespace Microsoft
{
    namespace WRL
    {
        namespace Wrappers
        {
            // Adds a wrapper for thread handles to the existing set of WRL handle wrapper classes
            typedef HandleT<HandleTraits::HANDLENullTraits> Thread;
        }
    }
}

namespace Microsoft
{
    namespace IndirectDisp
    {
        /// <summary>
        /// Manages the creation and lifetime of a Direct3D render device.
        /// </summary>
        struct Direct3DDevice
        {
            Direct3DDevice(LUID AdapterLuid);
            Direct3DDevice();
            HRESULT Init();

            LUID AdapterLuid;
            Microsoft::WRL::ComPtr<IDXGIFactory5> DxgiFactory;
            Microsoft::WRL::ComPtr<IDXGIAdapter1> Adapter;
            Microsoft::WRL::ComPtr<ID3D11Device> Device;
            Microsoft::WRL::ComPtr<ID3D11DeviceContext> DeviceContext;
        };

        /// <summary>
        /// Manages a thread that consumes buffers from an indirect display swap-chain object.
        /// </summary>
        class SwapChainProcessor
        {
        public:
            SwapChainProcessor(IDDCX_SWAPCHAIN hSwapChain, std::shared_ptr<Direct3DDevice> Device, HANDLE NewFrameEvent);
            ~SwapChainProcessor();
            bool Started() const noexcept;

        private:
            static DWORD CALLBACK RunThread(LPVOID Argument);

            void Run();
            void RunCore();

            IDDCX_SWAPCHAIN m_hSwapChain;
            std::shared_ptr<Direct3DDevice> m_Device;
            HANDLE m_hAvailableBufferEvent;
            Microsoft::WRL::Wrappers::Thread m_hThread;
            Microsoft::WRL::Wrappers::Event m_hTerminateEvent;
        };

        class IndirectDeviceContext
        {
        public:
            explicit IndirectDeviceContext(WDFDEVICE device);

            NTSTATUS InitAdapter();
            void FinishInit(IDDCX_ADAPTER adapter, NTSTATUS status);
            void ReleaseAdapter();
            NTSTATUS Query(UuVirtualDisplay::QueryResult& result);
            NTSTATUS Create(const UuVirtualDisplay::Monitor& mode);
            NTSTATUS Remove(uint32_t slot);

        private:
            struct Slot
            {
                IDDCX_MONITOR object = nullptr;
                UuVirtualDisplay::Monitor mode = {};
            };

            WDFDEVICE m_WdfDevice;
            std::mutex m_Topology;
            IDDCX_ADAPTER m_Adapter = nullptr;
            NTSTATUS m_InitStatus = STATUS_DEVICE_NOT_READY;
            std::array<Slot, UuVirtualDisplay::MaxSlots> m_Slots = {};
        };

        class IndirectMonitorContext
        {
        public:
            explicit IndirectMonitorContext(const UuVirtualDisplay::Monitor& mode) : Mode(mode), Edid(UuVirtualDisplay::MakeEdid(mode)) {}

            NTSTATUS AssignSwapChain(IDDCX_SWAPCHAIN SwapChain, LUID RenderAdapter, HANDLE NewFrameEvent);
            void UnassignSwapChain();
            const UuVirtualDisplay::Monitor Mode;
            const UuVirtualDisplay::Edid Edid;

        private:
            std::mutex m_SwapChain;
            std::unique_ptr<SwapChainProcessor> m_ProcessingThread;
        };
    }
}
