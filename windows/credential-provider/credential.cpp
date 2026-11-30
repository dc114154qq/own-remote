#include <windows.h>
#include <credentialprovider.h>
#include <ntsecapi.h>
#include <sddl.h>
#include <shlwapi.h>
#include <wincrypt.h>
#include <wtsapi32.h>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <new>

namespace {
const GUID providerId = {0x57b36d73, 0x6c16, 0x4b9d, {0xa5, 0x32, 0x65, 0xc8, 0x21, 0x7f, 0xc2, 0x49}};
constexpr wchar_t settings[] = L"SYSTEM\\CurrentControlSet\\Services\\UuRemoteService\\Parameters";
constexpr wchar_t pendingName[] = L"PendingWindowsSignIn";
constexpr wchar_t requestMutex[] = L"Global\\OwnRemoteWindowsSignInRequest";
constexpr size_t headerSize = 12;
std::atomic_long objects = 0;
static_assert(offsetof(WTSINFOEXW, Data) == 8);
static_assert(offsetof(WTSINFOEX_LEVEL1_W, SessionFlags) == 8);

struct Request {
    BYTE buffer[4096]{};
    DWORD size = sizeof(buffer);
    uint64_t deadline = 0;
    bool read(HKEY key) noexcept {
        if (RegGetValueW(key, nullptr, pendingName, RRF_RT_REG_BINARY, nullptr, buffer, &size) != ERROR_SUCCESS ||
            size <= headerSize) return false;
        DWORD expected = 0;
        DWORD actual = 0;
        std::memcpy(&deadline, buffer, sizeof(deadline));
        std::memcpy(&expected, buffer + sizeof(deadline), sizeof(expected));
        FILETIME now{};
        GetSystemTimeAsFileTime(&now);
        ULARGE_INTEGER ticks{};
        ticks.LowPart = now.dwLowDateTime;
        ticks.HighPart = now.dwHighDateTime;
        return expected != 0 && ProcessIdToSessionId(GetCurrentProcessId(), &actual) && actual == expected &&
            actual == WTSGetActiveConsoleSessionId() && ticks.QuadPart <= deadline &&
            deadline - ticks.QuadPart <= 150000000ULL;
    }
};

uint64_t readableDeadline() noexcept {
    HKEY key = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, settings, 0, KEY_QUERY_VALUE, &key) != ERROR_SUCCESS) return 0;
    Request request;
    const uint64_t result = request.read(key) ? request.deadline : 0;
    RegCloseKey(key);
    return result;
}

bool configuredAccount(HKEY key, wchar_t (&domain)[256], wchar_t (&user)[256]) noexcept {
    wchar_t value[256]{};
    DWORD size = sizeof(value);
    if (RegGetValueW(key, nullptr, L"OwnerSid", RRF_RT_REG_SZ, nullptr, value, &size) != ERROR_SUCCESS) return false;
    PSID sid = nullptr;
    if (!ConvertStringSidToSidW(value, &sid)) return false;
    DWORD userSize = ARRAYSIZE(user);
    DWORD domainSize = ARRAYSIZE(domain);
    SID_NAME_USE use{};
    const bool mapped = LookupAccountSidW(nullptr, sid, user, &userSize, domain, &domainSize, &use) &&
        use == SidTypeUser && *domain != L'\0' && *user != L'\0';
    LocalFree(sid);
    return mapped;
}

bool consume(Request& request, wchar_t (&domain)[256], wchar_t (&user)[256]) noexcept {
    HANDLE mutex = CreateMutexW(nullptr, FALSE, requestMutex);
    if (!mutex) return false;
    const DWORD waited = WaitForSingleObject(mutex, 100);
    bool success = false;
    if (waited == WAIT_OBJECT_0 || waited == WAIT_ABANDONED) {
        HKEY key = nullptr;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, settings, 0, KEY_QUERY_VALUE | KEY_SET_VALUE, &key) == ERROR_SUCCESS) {
            success = request.read(key) && configuredAccount(key, domain, user) &&
                RegDeleteValueW(key, pendingName) == ERROR_SUCCESS;
            RegCloseKey(key);
        }
        ReleaseMutex(mutex);
    }
    CloseHandle(mutex);
    return success;
}

HRESULT negotiatePackage(ULONG& package) noexcept {
    LSA_HANDLE lsa = nullptr;
    NTSTATUS status = LsaConnectUntrusted(&lsa);
    if (status != 0) return HRESULT_FROM_WIN32(LsaNtStatusToWinError(status));
    char packageName[] = "Negotiate";
    LSA_STRING name{sizeof(packageName) - 1, sizeof(packageName), packageName};
    status = LsaLookupAuthenticationPackage(lsa, &name, &package);
    LsaDeregisterLogonProcess(lsa);
    return status == 0 ? S_OK : HRESULT_FROM_WIN32(LsaNtStatusToWinError(status));
}

HRESULT serialize(CREDENTIAL_PROVIDER_USAGE_SCENARIO scenario, const wchar_t* domain, const wchar_t* user,
    const BYTE* password, USHORT passwordBytes, CREDENTIAL_PROVIDER_CREDENTIAL_SERIALIZATION* result) noexcept {
    ULONG package = 0;
    const HRESULT hr = negotiatePackage(package);
    if (FAILED(hr)) return hr;
    const auto domainBytes = static_cast<USHORT>(wcslen(domain) * sizeof(wchar_t));
    const auto userBytes = static_cast<USHORT>(wcslen(user) * sizeof(wchar_t));
    const ULONG size = sizeof(KERB_INTERACTIVE_UNLOCK_LOGON) + domainBytes + userBytes + passwordBytes;
    auto* raw = static_cast<BYTE*>(CoTaskMemAlloc(size));
    if (!raw) return E_OUTOFMEMORY;
    auto* data = reinterpret_cast<KERB_INTERACTIVE_UNLOCK_LOGON*>(raw);
    *data = {};
    data->Logon.MessageType = scenario == CPUS_UNLOCK_WORKSTATION ? KerbWorkstationUnlockLogon : KerbInteractiveLogon;
    ULONG offset = sizeof(*data);
    const auto pack = [&](UNICODE_STRING& field, const void* source, USHORT bytes) {
        std::memcpy(raw + offset, source, bytes);
        field = {bytes, bytes, reinterpret_cast<PWSTR>(static_cast<ULONG_PTR>(offset))};
        offset += bytes;
    };
    pack(data->Logon.LogonDomainName, domain, domainBytes);
    pack(data->Logon.UserName, user, userBytes);
    pack(data->Logon.Password, password, passwordBytes);
    result->ulAuthenticationPackage = package;
    result->clsidCredentialProvider = providerId;
    result->cbSerialization = size;
    result->rgbSerialization = raw;
    return S_OK;
}

struct Notifications {
    IStream* stream;
    HMODULE owner;
    HANDLE stop;
    UINT_PTR context;
    uint64_t previous;
};

DWORD WINAPI watchRequests(void* argument) {
    auto* args = static_cast<Notifications*>(argument);
    ICredentialProviderEvents* events = nullptr;
    const HRESULT com = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (SUCCEEDED(com)) {
        if (SUCCEEDED(CoGetInterfaceAndReleaseStream(args->stream, IID_PPV_ARGS(&events)))) {
            while (WaitForSingleObject(args->stop, 250) == WAIT_TIMEOUT) {
                const uint64_t deadline = readableDeadline();
                if (deadline && deadline != args->previous) events->CredentialsChanged(args->context);
                args->previous = deadline;
            }
            events->Release();
        }
        CoUninitialize();
    } else {
        args->stream->Release();
    }
    const HMODULE owner = args->owner;
    CloseHandle(args->stop);
    delete args;
    FreeLibraryAndExitThread(owner, 0);
}

class Provider final : public ICredentialProvider, public ICredentialProviderCredential2 {
    std::atomic_ulong refs{1};
    CREDENTIAL_PROVIDER_USAGE_SCENARIO scenario = CPUS_INVALID;
    HANDLE stop = nullptr;
public:
    Provider() noexcept { ++objects; }
    ~Provider() { UnAdvise(); --objects; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** target) override {
        if (!target) return E_POINTER;
        *target = nullptr;
        if (iid == IID_IUnknown || iid == IID_ICredentialProvider) *target = static_cast<ICredentialProvider*>(this);
        else if (iid == IID_ICredentialProviderCredential) *target = static_cast<ICredentialProviderCredential*>(this);
        else if (iid == IID_ICredentialProviderCredential2) *target = static_cast<ICredentialProviderCredential2*>(this);
        else return E_NOINTERFACE;
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG count = --refs;
        if (count == 0) delete this;
        return count;
    }
    HRESULT STDMETHODCALLTYPE SetUsageScenario(CREDENTIAL_PROVIDER_USAGE_SCENARIO value, DWORD) override {
        if (value != CPUS_LOGON && value != CPUS_UNLOCK_WORKSTATION) return E_NOTIMPL;
        scenario = value;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE SetSerialization(const CREDENTIAL_PROVIDER_CREDENTIAL_SERIALIZATION*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE Advise(ICredentialProviderEvents* events, UINT_PTR context) override {
        UnAdvise();
        if (!events) return E_INVALIDARG;
        stop = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!stop) return HRESULT_FROM_WIN32(GetLastError());
        auto* args = new (std::nothrow) Notifications{};
        if (!args) { UnAdvise(); return E_OUTOFMEMORY; }
        args->context = context;
        args->previous = 0;
        HRESULT hr = S_OK;
        if (!DuplicateHandle(GetCurrentProcess(), stop, GetCurrentProcess(), &args->stop, 0, FALSE, DUPLICATE_SAME_ACCESS) ||
            !GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS, reinterpret_cast<LPCWSTR>(&providerId), &args->owner)) {
            hr = HRESULT_FROM_WIN32(GetLastError());
        }
        if (SUCCEEDED(hr)) hr = CoMarshalInterThreadInterfaceInStream(IID_ICredentialProviderEvents, events, &args->stream);
        if (SUCCEEDED(hr)) {
            HANDLE thread = CreateThread(nullptr, 0, watchRequests, args, 0, nullptr);
            if (thread) { CloseHandle(thread); return S_OK; }
            hr = HRESULT_FROM_WIN32(GetLastError());
        }
        if (args->stream) { CoReleaseMarshalData(args->stream); args->stream->Release(); }
        if (args->stop) CloseHandle(args->stop);
        if (args->owner) FreeLibrary(args->owner);
        delete args;
        UnAdvise();
        return hr;
    }
    HRESULT STDMETHODCALLTYPE Advise(ICredentialProviderCredentialEvents*) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE UnAdvise() override {
        if (stop) { SetEvent(stop); CloseHandle(stop); stop = nullptr; }
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetFieldDescriptorCount(DWORD* count) override { *count = 1; return S_OK; }
    HRESULT STDMETHODCALLTYPE GetFieldDescriptorAt(DWORD index, CREDENTIAL_PROVIDER_FIELD_DESCRIPTOR** descriptor) override {
        if (index != 0) return E_INVALIDARG;
        *descriptor = nullptr;
        auto* copy = static_cast<CREDENTIAL_PROVIDER_FIELD_DESCRIPTOR*>(CoTaskMemAlloc(sizeof(CREDENTIAL_PROVIDER_FIELD_DESCRIPTOR)));
        if (!copy) return E_OUTOFMEMORY;
        *copy = {0, CPFT_LARGE_TEXT, nullptr, GUID_NULL};
        const HRESULT hr = SHStrDupW(L"Own Remote", &copy->pszLabel);
        if (FAILED(hr)) { CoTaskMemFree(copy); return hr; }
        *descriptor = copy;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetCredentialCount(DWORD* count, DWORD* selected, BOOL* automatic) override {
        *automatic = scenario != CPUS_INVALID && readableDeadline() != 0;
        *count = *automatic ? 1 : 0;
        *selected = *automatic ? 0 : CREDENTIAL_PROVIDER_NO_DEFAULT;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetCredentialAt(DWORD index, ICredentialProviderCredential** credential) override {
        if (index != 0) return E_INVALIDARG;
        return QueryInterface(IID_PPV_ARGS(credential));
    }
    HRESULT STDMETHODCALLTYPE GetUserSid(PWSTR* sid) override {
        if (!sid) return E_POINTER;
        *sid = nullptr;
        HKEY key = nullptr;
        if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, settings, 0, KEY_QUERY_VALUE, &key) != ERROR_SUCCESS) return E_FAIL;
        wchar_t value[256]{};
        DWORD size = sizeof(value);
        const LSTATUS got = RegGetValueW(key, nullptr, L"OwnerSid", RRF_RT_REG_SZ, nullptr, value, &size);
        RegCloseKey(key);
        return got == ERROR_SUCCESS && *value ? SHStrDupW(value, sid) : E_FAIL;
    }
    HRESULT STDMETHODCALLTYPE SetSelected(BOOL* automatic) override {
        *automatic = readableDeadline() != 0;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE SetDeselected() override { return S_OK; }
    HRESULT STDMETHODCALLTYPE GetFieldState(DWORD id, CREDENTIAL_PROVIDER_FIELD_STATE* state,
        CREDENTIAL_PROVIDER_FIELD_INTERACTIVE_STATE* interactive) override {
        if (id != 0) return E_INVALIDARG;
        *state = CPFS_DISPLAY_IN_BOTH;
        *interactive = CPFIS_NONE;
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE GetStringValue(DWORD id, PWSTR* value) override {
        return id == 0 ? SHStrDupW(L"Own Remote", value) : E_INVALIDARG;
    }
    HRESULT STDMETHODCALLTYPE GetBitmapValue(DWORD, HBITMAP*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetCheckboxValue(DWORD, BOOL*, PWSTR*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetSubmitButtonValue(DWORD, DWORD*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetComboBoxValueCount(DWORD, DWORD*, DWORD*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetComboBoxValueAt(DWORD, DWORD, PWSTR*) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE SetStringValue(DWORD, PCWSTR) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE SetCheckboxValue(DWORD, BOOL) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE SetComboBoxSelectedValue(DWORD, DWORD) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE CommandLinkClicked(DWORD) override { return E_NOTIMPL; }
    HRESULT STDMETHODCALLTYPE GetSerialization(CREDENTIAL_PROVIDER_GET_SERIALIZATION_RESPONSE* response,
        CREDENTIAL_PROVIDER_CREDENTIAL_SERIALIZATION* serialization, PWSTR* text, CREDENTIAL_PROVIDER_STATUS_ICON* icon) override {
        *response = CPGSR_NO_CREDENTIAL_NOT_FINISHED;
        *serialization = {};
        *text = nullptr;
        *icon = CPSI_NONE;
        if (scenario != CPUS_LOGON && scenario != CPUS_UNLOCK_WORKSTATION) return S_OK;
        Request request;
        wchar_t domain[256]{};
        wchar_t user[256]{};
        if (!consume(request, domain, user)) return S_OK;
        DATA_BLOB source{request.size - static_cast<DWORD>(headerSize), request.buffer + headerSize};
        DATA_BLOB password{};
        if (!CryptUnprotectData(&source, nullptr, nullptr, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN, &password)) return S_OK;
        HRESULT result = E_INVALIDARG;
        if (password.cbData > 0 && password.cbData <= 512 && password.cbData % sizeof(wchar_t) == 0) {
            result = serialize(scenario, domain, user, password.pbData, static_cast<USHORT>(password.cbData), serialization);
        }
        SecureZeroMemory(password.pbData, password.cbData);
        LocalFree(password.pbData);
        if (SUCCEEDED(result)) *response = CPGSR_RETURN_CREDENTIAL_FINISHED;
        return result;
    }
    HRESULT STDMETHODCALLTYPE ReportResult(NTSTATUS status, NTSTATUS, PWSTR* text, CREDENTIAL_PROVIDER_STATUS_ICON* icon) override {
        *text = nullptr;
        *icon = CPSI_NONE;
        if (status != 0) {
            *icon = CPSI_ERROR;
            return SHStrDupW(L"Windows rejected the Own Remote sign-in request.", text);
        }
        return S_OK;
    }
};

class Factory final : public IClassFactory {
    std::atomic_ulong refs{1};
public:
    Factory() noexcept { ++objects; }
    ~Factory() { --objects; }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** target) override {
        if (!target) return E_POINTER;
        *target = nullptr;
        if (iid != IID_IUnknown && iid != IID_IClassFactory) return E_NOINTERFACE;
        *target = static_cast<IClassFactory*>(this);
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++refs; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG count = --refs;
        if (count == 0) delete this;
        return count;
    }
    HRESULT STDMETHODCALLTYPE CreateInstance(IUnknown* outer, REFIID iid, void** target) override {
        if (!target) return E_POINTER;
        *target = nullptr;
        if (outer) return CLASS_E_NOAGGREGATION;
        auto* provider = new (std::nothrow) Provider;
        if (!provider) return E_OUTOFMEMORY;
        const HRESULT hr = provider->QueryInterface(iid, target);
        provider->Release();
        return hr;
    }
    HRESULT STDMETHODCALLTYPE LockServer(BOOL lock) override {
        if (lock) ++objects;
        else --objects;
        return S_OK;
    }
};
}

STDAPI DllCanUnloadNow() { return objects == 0 ? S_OK : S_FALSE; }

STDAPI DllGetClassObject(REFCLSID cls, REFIID iid, void** target) {
    if (!target) return E_POINTER;
    *target = nullptr;
    if (cls != providerId) return CLASS_E_CLASSNOTAVAILABLE;
    auto* factory = new (std::nothrow) Factory;
    if (!factory) return E_OUTOFMEMORY;
    const HRESULT hr = factory->QueryInterface(iid, target);
    factory->Release();
    return hr;
}
