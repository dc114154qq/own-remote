/*++

Copyright (c) Microsoft Corporation

Abstract:

    UU Remote software-only indirect display driver, derived from the Microsoft IddCx sample under MS-PL.

Environment:

    User Mode, UMDF

--*/

#include "Driver.h"
#include <cstring>
#include <new>

using namespace std;
using namespace Microsoft::IndirectDisp;
using namespace Microsoft::WRL;
using namespace UuVirtualDisplay;

// Keep the connector index, EDID identity and Container ID constant for each slot.
static constexpr GUID MonitorContainerIds[MaxSlots] = {
    {0x94de5b91, 0xb6bd, 0x4448, {0xb5, 0x3b, 0xb3, 0x71, 0xb4, 0x6a, 0xf7, 0xc3}},
    {0x5f4bd30d, 0xf343, 0x4a4b, {0xb9, 0xc8, 0x15, 0x11, 0x92, 0x27, 0x0f, 0x45}},
    {0x6e2cbc4c, 0x4c2b, 0x4b60, {0x89, 0x6f, 0xf8, 0xa9, 0x64, 0x88, 0xff, 0xf5}},
    {0x416b36c2, 0x6f07, 0x4191, {0x8e, 0x57, 0x22, 0xcd, 0x4d, 0x41, 0x48, 0xa1}}
};

static std::mutex AdapterBinding;

static inline void FillSignalInfo(DISPLAYCONFIG_VIDEO_SIGNAL_INFO& Mode, DWORD Width, DWORD Height, DWORD VSync, bool bMonitorMode)
{
    Mode.activeSize.cx = Width;
    Mode.activeSize.cy = Height;
    Mode.totalSize.cx = Width + HorizontalBlanking;
    Mode.totalSize.cy = Height + VerticalBlanking;

    // See https://docs.microsoft.com/en-us/windows/win32/api/wingdi/ns-wingdi-displayconfig_video_signal_info
    Mode.AdditionalSignalInfo.vSyncFreqDivider = bMonitorMode ? 0 : 1;
    Mode.AdditionalSignalInfo.videoStandard = 255;

    Mode.vSyncFreq.Numerator = VSync;
    Mode.vSyncFreq.Denominator = 1;
    Mode.hSyncFreq.Numerator = VSync * Mode.totalSize.cy;
    Mode.hSyncFreq.Denominator = 1;

    Mode.scanLineOrdering = DISPLAYCONFIG_SCANLINE_ORDERING_PROGRESSIVE;

    Mode.pixelRate = static_cast<UINT64>(VSync) * Mode.totalSize.cx * Mode.totalSize.cy;
}

static IDDCX_MONITOR_MODE CreateIddCxMonitorMode(DWORD Width, DWORD Height, DWORD VSync, IDDCX_MONITOR_MODE_ORIGIN Origin = IDDCX_MONITOR_MODE_ORIGIN_DRIVER)
{
    IDDCX_MONITOR_MODE Mode = {};

    Mode.Size = sizeof(Mode);
    Mode.Origin = Origin;
    FillSignalInfo(Mode.MonitorVideoSignalInfo, Width, Height, VSync, true);

    return Mode;
}

static IDDCX_TARGET_MODE CreateIddCxTargetMode(DWORD Width, DWORD Height, DWORD VSync)
{
    IDDCX_TARGET_MODE Mode = {};

    Mode.Size = sizeof(Mode);
    FillSignalInfo(Mode.TargetVideoSignalInfo.targetVideoSignalInfo, Width, Height, VSync, false);

    return Mode;
}

extern "C" DRIVER_INITIALIZE DriverEntry;

EVT_WDF_DRIVER_DEVICE_ADD UuDeviceAdd;
EVT_WDF_DEVICE_D0_ENTRY UuDeviceD0Entry;
EVT_WDF_DEVICE_RELEASE_HARDWARE UuReleaseHardware;
EVT_IDD_CX_DEVICE_IO_CONTROL UuDeviceIoControl;

EVT_IDD_CX_ADAPTER_INIT_FINISHED UuAdapterInitFinished;
EVT_IDD_CX_ADAPTER_COMMIT_MODES UuAdapterCommitModes;

EVT_IDD_CX_PARSE_MONITOR_DESCRIPTION UuParseMonitorDescription;
EVT_IDD_CX_MONITOR_GET_DEFAULT_DESCRIPTION_MODES UuMonitorGetDefaultModes;
EVT_IDD_CX_MONITOR_QUERY_TARGET_MODES UuMonitorQueryModes;

EVT_IDD_CX_MONITOR_ASSIGN_SWAPCHAIN UuMonitorAssignSwapChain;
EVT_IDD_CX_MONITOR_UNASSIGN_SWAPCHAIN UuMonitorUnassignSwapChain;

struct IndirectDeviceContextWrapper
{
    IndirectDeviceContext* pContext;

    void Cleanup()
    {
        delete pContext;
        pContext = nullptr;
    }
};

struct IndirectMonitorContextWrapper
{
    IndirectMonitorContext* pContext;

    void Cleanup()
    {
        delete pContext;
        pContext = nullptr;
    }
};

// This macro creates the methods for accessing an IndirectDeviceContextWrapper as a context for a WDF object
WDF_DECLARE_CONTEXT_TYPE(IndirectDeviceContextWrapper);

WDF_DECLARE_CONTEXT_TYPE(IndirectMonitorContextWrapper);

extern "C" BOOL WINAPI DllMain(
    _In_ HINSTANCE hInstance,
    _In_ UINT dwReason,
    _In_opt_ LPVOID lpReserved)
{
    UNREFERENCED_PARAMETER(hInstance);
    UNREFERENCED_PARAMETER(lpReserved);
    UNREFERENCED_PARAMETER(dwReason);

    return TRUE;
}

_Use_decl_annotations_
extern "C" NTSTATUS DriverEntry(
    PDRIVER_OBJECT  pDriverObject,
    PUNICODE_STRING pRegistryPath
)
{
    WDF_DRIVER_CONFIG Config;
    NTSTATUS Status;

    WDF_OBJECT_ATTRIBUTES Attributes;
    WDF_OBJECT_ATTRIBUTES_INIT(&Attributes);

    WDF_DRIVER_CONFIG_INIT(&Config,
        UuDeviceAdd
    );

    Status = WdfDriverCreate(pDriverObject, pRegistryPath, &Attributes, &Config, WDF_NO_HANDLE);
    if (!NT_SUCCESS(Status))
    {
        return Status;
    }

    return Status;
}

_Use_decl_annotations_
NTSTATUS UuDeviceAdd(WDFDRIVER Driver, PWDFDEVICE_INIT pDeviceInit)
{
    NTSTATUS Status = STATUS_SUCCESS;
    WDF_PNPPOWER_EVENT_CALLBACKS PnpPowerCallbacks;

    UNREFERENCED_PARAMETER(Driver);

    WDF_PNPPOWER_EVENT_CALLBACKS_INIT(&PnpPowerCallbacks);
    PnpPowerCallbacks.EvtDeviceD0Entry = UuDeviceD0Entry;
    PnpPowerCallbacks.EvtDeviceReleaseHardware = UuReleaseHardware;
    WdfDeviceInitSetPnpPowerEventCallbacks(pDeviceInit, &PnpPowerCallbacks);

    IDD_CX_CLIENT_CONFIG IddConfig;
    IDD_CX_CLIENT_CONFIG_INIT(&IddConfig);

    IddConfig.EvtIddCxDeviceIoControl = UuDeviceIoControl;
    IddConfig.EvtIddCxAdapterInitFinished = UuAdapterInitFinished;

    IddConfig.EvtIddCxParseMonitorDescription = UuParseMonitorDescription;
    IddConfig.EvtIddCxMonitorGetDefaultDescriptionModes = UuMonitorGetDefaultModes;
    IddConfig.EvtIddCxMonitorQueryTargetModes = UuMonitorQueryModes;
    IddConfig.EvtIddCxAdapterCommitModes = UuAdapterCommitModes;
    IddConfig.EvtIddCxMonitorAssignSwapChain = UuMonitorAssignSwapChain;
    IddConfig.EvtIddCxMonitorUnassignSwapChain = UuMonitorUnassignSwapChain;

    WdfDeviceInitSetCharacteristics(pDeviceInit, FILE_DEVICE_SECURE_OPEN, TRUE);
    Status = IddCxDeviceInitConfig(pDeviceInit, &IddConfig);
    if (!NT_SUCCESS(Status))
    {
        return Status;
    }

    WDF_OBJECT_ATTRIBUTES Attr;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&Attr, IndirectDeviceContextWrapper);
    Attr.EvtCleanupCallback = [](WDFOBJECT Object)
    {
        // Automatically cleanup the context when the WDF object is about to be deleted
        auto* pContext = WdfObjectGet_IndirectDeviceContextWrapper(Object);
        if (pContext)
        {
            pContext->Cleanup();
        }
    };

    WDFDEVICE Device = nullptr;
    Status = WdfDeviceCreate(&pDeviceInit, &Attr, &Device);
    if (!NT_SUCCESS(Status))
    {
        return Status;
    }

    auto* context = WdfObjectGet_IndirectDeviceContextWrapper(Device);
    context->pContext = new (std::nothrow) IndirectDeviceContext(Device);
    if (!context->pContext) return STATUS_INSUFFICIENT_RESOURCES;

    Status = IddCxDeviceInitialize(Device);
    if (!NT_SUCCESS(Status)) return Status;
    return WdfDeviceCreateDeviceInterface(Device, &InterfaceId, nullptr);
}

_Use_decl_annotations_
NTSTATUS UuDeviceD0Entry(WDFDEVICE device, WDF_POWER_DEVICE_STATE previousState)
{
    UNREFERENCED_PARAMETER(previousState);
    return WdfObjectGet_IndirectDeviceContextWrapper(device)->pContext->InitAdapter();
}

_Use_decl_annotations_
NTSTATUS UuReleaseHardware(WDFDEVICE device, WDFCMRESLIST resources)
{
    UNREFERENCED_PARAMETER(resources);
    WdfObjectGet_IndirectDeviceContextWrapper(device)->pContext->ReleaseAdapter();
    return STATUS_SUCCESS;
}

_Use_decl_annotations_
VOID UuDeviceIoControl(WDFDEVICE device, WDFREQUEST request, size_t outputLength, size_t inputLength, ULONG code)
{
    auto& context = *WdfObjectGet_IndirectDeviceContextWrapper(device)->pContext;
    NTSTATUS status = STATUS_INVALID_DEVICE_REQUEST;
    ULONG_PTR bytesWritten = 0;
    PVOID buffer = nullptr;
    switch (code)
    {
    case Query:
        if (inputLength != 0) { status = STATUS_INVALID_PARAMETER; break; }
        status = WdfRequestRetrieveOutputBuffer(request, sizeof(QueryResult), &buffer, nullptr);
        if (NT_SUCCESS(status))
        {
            QueryResult result = {};
            status = context.Query(result);
            if (NT_SUCCESS(status))
            {
                std::memcpy(buffer, &result, sizeof(result));
                bytesWritten = sizeof(result);
            }
        }
        break;
    case Create:
        if (inputLength != sizeof(CreateRequest) || outputLength != 0) { status = STATUS_INVALID_PARAMETER; break; }
        status = WdfRequestRetrieveInputBuffer(request, sizeof(CreateRequest), &buffer, nullptr);
        if (NT_SUCCESS(status))
        {
            CreateRequest command = {};
            std::memcpy(&command, buffer, sizeof(command));
            status = command.version == Version && ValidMonitor(command.monitor) ?
                context.Create(command.monitor) : STATUS_INVALID_PARAMETER;
        }
        break;
    case Remove:
        if (inputLength != sizeof(RemoveRequest) || outputLength != 0) { status = STATUS_INVALID_PARAMETER; break; }
        status = WdfRequestRetrieveInputBuffer(request, sizeof(RemoveRequest), &buffer, nullptr);
        if (NT_SUCCESS(status))
        {
            RemoveRequest command = {};
            std::memcpy(&command, buffer, sizeof(command));
            status = command.version == Version && command.slot < MaxSlots ? context.Remove(command.slot) : STATUS_INVALID_PARAMETER;
        }
        break;
    }
    WdfRequestCompleteWithInformation(request, status, bytesWritten);
}

#pragma region Direct3DDevice

Direct3DDevice::Direct3DDevice(LUID AdapterLuid) : AdapterLuid(AdapterLuid)
{

}

Direct3DDevice::Direct3DDevice()
{
    AdapterLuid = LUID{};
}

HRESULT Direct3DDevice::Init()
{
    // The DXGI factory could be cached, but if a new render adapter appears on the system, a new factory needs to be
    // created. If caching is desired, check DxgiFactory->IsCurrent() each time and recreate the factory if !IsCurrent.
    HRESULT hr = CreateDXGIFactory2(0, IID_PPV_ARGS(&DxgiFactory));
    if (FAILED(hr))
    {
        return hr;
    }

    // Find the specified render adapter
    hr = DxgiFactory->EnumAdapterByLuid(AdapterLuid, IID_PPV_ARGS(&Adapter));
    if (FAILED(hr))
    {
        return hr;
    }

    // Create a D3D device using the render adapter. BGRA support is required by the WHQL test suite.
    hr = D3D11CreateDevice(Adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &Device, nullptr, &DeviceContext);
    if (FAILED(hr))
    {
        // If creating the D3D device failed, it's possible the render GPU was lost (e.g. detachable GPU) or else the
        // system is in a transient state.
        return hr;
    }

    return S_OK;
}

#pragma endregion

#pragma region SwapChainProcessor

SwapChainProcessor::SwapChainProcessor(IDDCX_SWAPCHAIN hSwapChain, shared_ptr<Direct3DDevice> Device, HANDLE NewFrameEvent)
    : m_hSwapChain(hSwapChain), m_Device(Device), m_hAvailableBufferEvent(NewFrameEvent)
{
    m_hTerminateEvent.Attach(CreateEvent(nullptr, FALSE, FALSE, nullptr));

    if (m_hTerminateEvent.Get()) m_hThread.Attach(CreateThread(nullptr, 0, RunThread, this, 0, nullptr));
}

SwapChainProcessor::~SwapChainProcessor()
{
    // Alert the swap-chain processing thread to terminate
    SetEvent(m_hTerminateEvent.Get());

    if (m_hThread.Get())
    {
        SetEvent(m_hTerminateEvent.Get());
        WaitForSingleObject(m_hThread.Get(), INFINITE);
    }
}

bool SwapChainProcessor::Started() const noexcept
{
    return m_hThread.Get() != nullptr;
}

DWORD CALLBACK SwapChainProcessor::RunThread(LPVOID Argument)
{
    reinterpret_cast<SwapChainProcessor*>(Argument)->Run();
    return 0;
}

void SwapChainProcessor::Run()
{
    // For improved performance, make use of the Multimedia Class Scheduler Service, which will intelligently
    // prioritize this thread for improved throughput in high CPU-load scenarios.
    DWORD AvTask = 0;
    HANDLE AvTaskHandle = AvSetMmThreadCharacteristicsW(L"Distribution", &AvTask);

    RunCore();

    // Always delete the swap-chain object when swap-chain processing loop terminates in order to kick the system to
    // provide a new swap-chain if necessary.
    WdfObjectDelete((WDFOBJECT)m_hSwapChain);
    m_hSwapChain = nullptr;

    if (AvTaskHandle) AvRevertMmThreadCharacteristics(AvTaskHandle);
}

void SwapChainProcessor::RunCore()
{
    // Get the DXGI device interface
    ComPtr<IDXGIDevice> DxgiDevice;
    HRESULT hr = m_Device->Device.As(&DxgiDevice);
    if (FAILED(hr))
    {
        return;
    }

    IDARG_IN_SWAPCHAINSETDEVICE SetDevice = {};
    SetDevice.pDevice = DxgiDevice.Get();

    hr = IddCxSwapChainSetDevice(m_hSwapChain, &SetDevice);
    if (FAILED(hr))
    {
        return;
    }

    // Capture is performed by the authorized desktop app. The IDD only drains the DWM swap chain.
    while (WaitForSingleObject(m_hTerminateEvent.Get(), 0) == WAIT_TIMEOUT)
    {
        IDARG_OUT_RELEASEANDACQUIREBUFFER buffer = {};
        hr = IddCxSwapChainReleaseAndAcquireBuffer(m_hSwapChain, &buffer);
        if (hr == E_PENDING)
        {
            HANDLE events[] = {m_hTerminateEvent.Get(), m_hAvailableBufferEvent};
            const DWORD wake = WaitForMultipleObjects(ARRAYSIZE(events), events, FALSE, 16);
            if (wake == WAIT_OBJECT_0 + 1 || wake == WAIT_TIMEOUT) continue;
            return;
        }
        if (FAILED(hr)) return;
        if (buffer.MetaData.pSurface) buffer.MetaData.pSurface->Release();
        if (FAILED(IddCxSwapChainFinishedProcessingFrame(m_hSwapChain))) return;
    }
}

#pragma endregion

IndirectDeviceContext::IndirectDeviceContext(WDFDEVICE device) : m_WdfDevice(device) {}

NTSTATUS IndirectDeviceContext::InitAdapter()
{
    std::lock_guard bind(AdapterBinding);
    std::lock_guard lock(m_Topology);
    if (m_Adapter) return STATUS_SUCCESS;

    IDDCX_ADAPTER_CAPS caps = {};
    caps.Size = sizeof(caps);
    caps.MaxMonitorsSupported = MaxSlots;
    caps.EndPointDiagnostics.Size = sizeof(caps.EndPointDiagnostics);
    caps.EndPointDiagnostics.GammaSupport = IDDCX_FEATURE_IMPLEMENTATION_NONE;
    caps.EndPointDiagnostics.TransmissionType = IDDCX_TRANSMISSION_TYPE_WIRED_OTHER;
    caps.EndPointDiagnostics.pEndPointFriendlyName = L"UU Remote Virtual Display";
    caps.EndPointDiagnostics.pEndPointManufacturerName = L"UU Remote Personal";
    caps.EndPointDiagnostics.pEndPointModelName = L"UU Virtual Display Adapter";

    IDDCX_ENDPOINT_VERSION version = {};
    version.Size = sizeof(version);
    version.MajorVer = Version;
    caps.EndPointDiagnostics.pFirmwareVersion = &version;
    caps.EndPointDiagnostics.pHardwareVersion = &version;

    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, IndirectDeviceContextWrapper);
    IDARG_IN_ADAPTER_INIT input = {};
    input.WdfDevice = m_WdfDevice;
    input.pCaps = &caps;
    input.ObjectAttributes = &attributes;
    IDARG_OUT_ADAPTER_INIT output = {};
    const NTSTATUS status = IddCxAdapterInitAsync(&input, &output);
    if (!NT_SUCCESS(status)) return status;
    m_Adapter = output.AdapterObject;
    WdfObjectGet_IndirectDeviceContextWrapper(m_Adapter)->pContext = this;
    return STATUS_SUCCESS;
}

void IndirectDeviceContext::FinishInit(IDDCX_ADAPTER adapter, NTSTATUS status)
{
    std::lock_guard lock(m_Topology);
    if (m_Adapter == adapter) m_InitStatus = status;
}

void IndirectDeviceContext::ReleaseAdapter()
{
    std::lock_guard lock(m_Topology);
    // IddCx owns teardown of the monitor and adapter objects when the device stops.
    m_Adapter = nullptr;
    m_InitStatus = STATUS_DEVICE_NOT_READY;
    m_Slots = {};
}

NTSTATUS IndirectDeviceContext::Query(QueryResult& result)
{
    std::lock_guard lock(m_Topology);
    if (!NT_SUCCESS(m_InitStatus)) return m_InitStatus;
    result.version = Version;
    result.maxSlots = MaxSlots;
    for (const auto& slot : m_Slots)
    {
        if (slot.object) result.monitors[result.activeCount++] = slot.mode;
    }
    return STATUS_SUCCESS;
}

NTSTATUS IndirectDeviceContext::Create(const Monitor& requested)
{
    std::lock_guard lock(m_Topology);
    if (!NT_SUCCESS(m_InitStatus)) return m_InitStatus;
    auto& slot = m_Slots[requested.slot];
    if (slot.object)
    {
        const auto& existing = slot.mode;
        return requested.width == existing.width && requested.height == existing.height && requested.hz == existing.hz ?
            STATUS_SUCCESS : STATUS_DEVICE_BUSY;
    }

    std::unique_ptr<IndirectMonitorContext> context(new (std::nothrow) IndirectMonitorContext(requested));
    if (!context) return STATUS_INSUFFICIENT_RESOURCES;
    WDF_OBJECT_ATTRIBUTES attributes;
    WDF_OBJECT_ATTRIBUTES_INIT_CONTEXT_TYPE(&attributes, IndirectMonitorContextWrapper);
    attributes.EvtCleanupCallback = [](WDFOBJECT object) { WdfObjectGet_IndirectMonitorContextWrapper(object)->Cleanup(); };

    IDDCX_MONITOR_INFO info = {};
    info.Size = sizeof(info);
    info.MonitorType = DISPLAYCONFIG_OUTPUT_TECHNOLOGY_INDIRECT_VIRTUAL;
    info.ConnectorIndex = requested.slot;
    info.MonitorContainerId = MonitorContainerIds[requested.slot];
    info.MonitorDescription.Size = sizeof(info.MonitorDescription);
    info.MonitorDescription.Type = IDDCX_MONITOR_DESCRIPTION_TYPE_EDID;
    info.MonitorDescription.DataSize = static_cast<UINT>(context->Edid.size());
    info.MonitorDescription.pData = const_cast<uint8_t*>(context->Edid.data());

    IDARG_IN_MONITORCREATE input = {};
    input.pMonitorInfo = &info;
    input.ObjectAttributes = &attributes;
    IDARG_OUT_MONITORCREATE output = {};
    NTSTATUS status = IddCxMonitorCreate(m_Adapter, &input, &output);
    if (!NT_SUCCESS(status)) return status;
    WdfObjectGet_IndirectMonitorContextWrapper(output.MonitorObject)->pContext = context.release();

    IDARG_OUT_MONITORARRIVAL arrival = {};
    status = IddCxMonitorArrival(output.MonitorObject, &arrival);
    if (!NT_SUCCESS(status))
    {
        WdfObjectDelete(output.MonitorObject);
        return status;
    }
    slot = {output.MonitorObject, requested};
    return STATUS_SUCCESS;
}

NTSTATUS IndirectDeviceContext::Remove(uint32_t index)
{
    std::lock_guard lock(m_Topology);
    if (!NT_SUCCESS(m_InitStatus)) return m_InitStatus;
    auto& slot = m_Slots[index];
    if (!slot.object) return STATUS_SUCCESS;
    const NTSTATUS status = IddCxMonitorDeparture(slot.object);
    if (NT_SUCCESS(status)) slot = {};
    return status;
}

NTSTATUS IndirectMonitorContext::AssignSwapChain(IDDCX_SWAPCHAIN swapChain, LUID renderAdapter, HANDLE newFrameEvent)
{
    std::lock_guard lock(m_SwapChain);
    m_ProcessingThread.reset();
    try
    {
        auto device = std::make_shared<Direct3DDevice>(renderAdapter);
        if (SUCCEEDED(device->Init()))
        {
            auto processor = std::make_unique<SwapChainProcessor>(swapChain, device, newFrameEvent);
            if (processor->Started())
            {
                m_ProcessingThread = std::move(processor);
                return STATUS_SUCCESS;
            }
        }
    }
    catch (const std::bad_alloc&) {}
    // Let Windows assign a new chain after temporary GPU or resource failures.
    WdfObjectDelete(swapChain);
    return STATUS_SUCCESS;
}

void IndirectMonitorContext::UnassignSwapChain()
{
    std::lock_guard lock(m_SwapChain);
    m_ProcessingThread.reset();
}

_Use_decl_annotations_
NTSTATUS UuAdapterInitFinished(IDDCX_ADAPTER adapter, const IDARG_IN_ADAPTER_INIT_FINISHED* input)
{
    std::lock_guard bind(AdapterBinding);
    auto* context = WdfObjectGet_IndirectDeviceContextWrapper(adapter)->pContext;
    if (!context) return STATUS_DEVICE_NOT_READY;
    context->FinishInit(adapter, input->AdapterInitStatus);
    return input->AdapterInitStatus;
}

_Use_decl_annotations_
NTSTATUS UuAdapterCommitModes(IDDCX_ADAPTER adapter, const IDARG_IN_COMMITMODES* input)
{
    UNREFERENCED_PARAMETER(adapter);
    UNREFERENCED_PARAMETER(input);
    // A virtual sink has no physical panel to program. IddCx assigns the mode's swap chain.
    return STATUS_SUCCESS;
}

_Use_decl_annotations_
NTSTATUS UuParseMonitorDescription(const IDARG_IN_PARSEMONITORDESCRIPTION* input, IDARG_OUT_PARSEMONITORDESCRIPTION* output)
{
    Edid edid;
    if (input->MonitorDescription.Type != IDDCX_MONITOR_DESCRIPTION_TYPE_EDID ||
        input->MonitorDescription.DataSize != edid.size() || !input->MonitorDescription.pData) return STATUS_INVALID_PARAMETER;
    std::memcpy(edid.data(), input->MonitorDescription.pData, edid.size());
    Monitor mode = {};
    if (!ReadEdid(edid, mode)) return STATUS_INVALID_PARAMETER;

    output->MonitorModeBufferOutputCount = 1;
    output->PreferredMonitorModeIdx = 0;
    if (input->MonitorModeBufferInputCount > 0)
    {
        input->pMonitorModes[0] = CreateIddCxMonitorMode(mode.width, mode.height, mode.hz,
            IDDCX_MONITOR_MODE_ORIGIN_MONITORDESCRIPTOR);
    }
    return STATUS_SUCCESS;
}

_Use_decl_annotations_
NTSTATUS UuMonitorGetDefaultModes(IDDCX_MONITOR monitor, const IDARG_IN_GETDEFAULTDESCRIPTIONMODES* input,
    IDARG_OUT_GETDEFAULTDESCRIPTIONMODES* output)
{
    const auto& mode = WdfObjectGet_IndirectMonitorContextWrapper(monitor)->pContext->Mode;
    output->DefaultMonitorModeBufferOutputCount = 1;
    output->PreferredMonitorModeIdx = 0;
    if (input->DefaultMonitorModeBufferInputCount > 0)
        input->pDefaultMonitorModes[0] = CreateIddCxMonitorMode(mode.width, mode.height, mode.hz);
    return STATUS_SUCCESS;
}

_Use_decl_annotations_
NTSTATUS UuMonitorQueryModes(IDDCX_MONITOR monitor, const IDARG_IN_QUERYTARGETMODES* input, IDARG_OUT_QUERYTARGETMODES* output)
{
    const auto& mode = WdfObjectGet_IndirectMonitorContextWrapper(monitor)->pContext->Mode;
    output->TargetModeBufferOutputCount = 1;
    if (input->TargetModeBufferInputCount > 0)
        input->pTargetModes[0] = CreateIddCxTargetMode(mode.width, mode.height, mode.hz);
    return STATUS_SUCCESS;
}

_Use_decl_annotations_
NTSTATUS UuMonitorAssignSwapChain(IDDCX_MONITOR monitor, const IDARG_IN_SETSWAPCHAIN* input)
{
    return WdfObjectGet_IndirectMonitorContextWrapper(monitor)->pContext->AssignSwapChain(
        input->hSwapChain, input->RenderAdapterLuid, input->hNextSurfaceAvailable);
}

_Use_decl_annotations_
NTSTATUS UuMonitorUnassignSwapChain(IDDCX_MONITOR monitor)
{
    WdfObjectGet_IndirectMonitorContextWrapper(monitor)->pContext->UnassignSwapChain();
    return STATUS_SUCCESS;
}
