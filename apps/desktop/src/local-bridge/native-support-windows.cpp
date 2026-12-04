#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <winternl.h>
#include <wincrypt.h>
#include <fcntl.h>
#include <io.h>

#include <charconv>
#include <cstdio>
#include <iostream>
#include <memory>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace {
constexpr DWORD fileLimit = 1024 * 1024;
constexpr size_t inputLimit = 2 * fileLimit;

struct CloseFile {
    void operator()(HANDLE handle) const { CloseHandle(handle); }
};
using File = std::unique_ptr<void, CloseFile>;

using OpenRelative = NTSTATUS (NTAPI *)(
    PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, PIO_STATUS_BLOCK, PLARGE_INTEGER,
    ULONG, ULONG, ULONG, ULONG, PVOID, ULONG);

std::wstring wide(std::string_view input) {
    const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()), nullptr, 0);
    if (length <= 0 || length >= 32767) return {};
    std::wstring result(length, L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, input.data(), static_cast<int>(input.size()), result.data(), length);
    return result;
}

std::vector<std::wstring_view> components(std::wstring_view path) {
    std::vector<std::wstring_view> result;
    while (true) {
        const size_t separator = path.find(L'\\');
        const auto part = path.substr(0, separator);
        if (part.empty() || part.size() > 255 || part.back() == L'.' || part.back() == L' ' ||
            part.find_first_of(L"/:<>\"|?*") != std::wstring_view::npos) return {};
        for (wchar_t ch : part) {
            if (ch < 32) return {};
        }
        result.push_back(part);
        if (separator == std::wstring_view::npos) return result;
        path.remove_prefix(separator + 1);
    }
}

bool attributes(HANDLE file, bool directory, BY_HANDLE_FILE_INFORMATION& info) {
    return GetFileType(file) == FILE_TYPE_DISK && GetFileInformationByHandle(file, &info) &&
        !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) &&
        ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) == directory;
}

bool hasExactName(HANDLE file, std::wstring_view name) {
    const DWORD length = GetFinalPathNameByHandleW(file, nullptr, 0, FILE_NAME_NORMALIZED | VOLUME_NAME_NONE);
    if (length == 0 || length > 32768) return false;
    std::wstring path(length, L'\0');
    const DWORD written = GetFinalPathNameByHandleW(file, path.data(), length, FILE_NAME_NORMALIZED | VOLUME_NAME_NONE);
    if (written == 0 || written >= length) return false;
    path.resize(written);
    const size_t lastSeparator = path.rfind(L'\\');
    return lastSeparator != std::wstring::npos && std::wstring_view(path).substr(lastSeparator + 1) == name;
}

File openRelative(HANDLE parent, std::wstring_view name, bool directory, bool write, bool setMode, NTSTATUS& status) {
    static const auto open = reinterpret_cast<OpenRelative>(
        GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtCreateFile"));
    if (!open) return {};
    const auto bytes = static_cast<USHORT>(name.size() * sizeof(wchar_t));
    UNICODE_STRING filename{bytes, bytes, const_cast<wchar_t*>(name.data())};
    OBJECT_ATTRIBUTES object{};
    InitializeObjectAttributes(&object, &filename, OBJ_CASE_INSENSITIVE, parent, nullptr);
    IO_STATUS_BLOCK io{};
    HANDLE handle = nullptr;
    const ACCESS_MASK access = FILE_READ_ATTRIBUTES | SYNCHRONIZE |
        (directory ? FILE_TRAVERSE : write ? FILE_WRITE_DATA : FILE_READ_DATA) |
        (setMode ? FILE_WRITE_ATTRIBUTES : 0);
    const ULONG options = FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT |
        (directory ? FILE_DIRECTORY_FILE : FILE_NON_DIRECTORY_FILE);
    // One component, relative to a verified directory handle. Refuse a
    // reparse point itself and keep ancestors open without share-delete.
    status = open(&handle, access, &object, &io, nullptr, FILE_ATTRIBUTE_NORMAL,
        directory ? FILE_SHARE_READ | FILE_SHARE_WRITE : FILE_SHARE_READ,
        write ? FILE_OPEN_IF : FILE_OPEN, options, nullptr, 0);
    return status >= 0 ? File(handle) : File{};
}

std::string identity(HANDLE file) {
    FILE_ID_INFO info{};
    if (!GetFileInformationByHandleEx(file, FileIdInfo, &info, sizeof(info))) return {};
    std::string result;
    const auto appendHex = [&](unsigned char byte) {
        constexpr char hex[] = "0123456789abcdef";
        result += hex[byte >> 4];
        result += hex[byte & 15];
    };
    for (size_t index = 0; index < sizeof(info.VolumeSerialNumber); ++index) {
        appendHex(static_cast<unsigned char>(info.VolumeSerialNumber >> (index * 8)));
    }
    for (auto byte : info.FileId.Identifier) appendHex(byte);
    return result;
}

bool descend(std::vector<File>& directories, const std::vector<std::wstring_view>& names, size_t count, NTSTATUS& status) {
    for (size_t index = 0; index < count; ++index) {
        status = 0;
        auto directory = openRelative(directories.back().get(), names[index], true, false, false, status);
        BY_HANDLE_FILE_INFORMATION info{};
        if (!directory || !attributes(directory.get(), true, info) || !hasExactName(directory.get(), names[index])) return false;
        directories.push_back(std::move(directory));
    }
    return true;
}

std::vector<File> approvedRoot(const std::wstring& root) {
    if (root.size() <= 3 || !((root[0] >= L'A' && root[0] <= L'Z') || (root[0] >= L'a' && root[0] <= L'z')) ||
        root[1] != L':' || root[2] != L'\\') return {};
    const auto names = components(std::wstring_view(root).substr(3));
    if (names.empty()) return {};

    const auto drivePath = root.substr(0, 3);
    const UINT driveType = GetDriveTypeW(drivePath.c_str());
    if (driveType != DRIVE_FIXED && driveType != DRIVE_REMOVABLE) return {};
    HANDLE drive = CreateFileW(drivePath.c_str(), FILE_READ_ATTRIBUTES | FILE_TRAVERSE | SYNCHRONIZE,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING,
        FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (drive == INVALID_HANDLE_VALUE) return {};
    std::vector<File> directories;
    directories.emplace_back(drive);
    BY_HANDLE_FILE_INFORMATION info{};
    NTSTATUS status{};
    if (!attributes(drive, true, info) || !descend(directories, names, names.size(), status)) return {};
    return directories;
}

bool number(std::string_view text, DWORD max, DWORD& value) {
    const auto result = std::from_chars(text.data(), text.data() + text.size(), value);
    return result.ec == std::errc{} && result.ptr == text.data() + text.size() && value <= max;
}

bool decode(const std::string& encoded, std::vector<BYTE>& bytes) {
    if (encoded.empty()) return true;
    DWORD size = 0;
    const auto length = static_cast<DWORD>(encoded.size());
    const DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_STRICT;
    if (!CryptStringToBinaryA(encoded.data(), length, flags, nullptr, &size, nullptr, nullptr) || size > fileLimit) return false;
    bytes.resize(size);
    return CryptStringToBinaryA(encoded.data(), length, flags, bytes.data(), &size, nullptr, nullptr) != FALSE;
}

int reportOpenFailure(NTSTATUS status, bool writing) {
    constexpr auto nameNotFound = static_cast<NTSTATUS>(0xC0000034u);
    constexpr auto pathNotFound = static_cast<NTSTATUS>(0xC000003Au);
    if (writing || (status != nameNotFound && status != pathNotFound)) return 1;
    std::cout << "{\"found\":false}";
    return 0;
}

int reportSize(ULONGLONG size) {
    std::cout << "{\"size\":" << size << '}';
    return 0;
}

int readFile(HANDLE file, DWORD limit, const BY_HANDLE_FILE_INFORMATION& info) {
    const auto size = (static_cast<ULONGLONG>(info.nFileSizeHigh) << 32) | info.nFileSizeLow;
    if (size > limit) return reportSize(size);
    std::vector<BYTE> bytes(limit + 1);
    DWORD count = 0;
    if (!ReadFile(file, bytes.data(), limit + 1, &count, nullptr)) return 1;
    if (count > limit) return reportSize(count);

    std::string encoded;
    if (count > 0) {
        DWORD capacity = 0;
        constexpr DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
        if (!CryptBinaryToStringA(bytes.data(), count, flags, nullptr, &capacity)) return 1;
        encoded.resize(capacity);
        if (!CryptBinaryToStringA(bytes.data(), count, flags, encoded.data(), &capacity)) return 1;
        encoded.resize(capacity);
    }
    std::cout << "{\"found\":true,\"contentB64\":\"" << encoded << "\"}";
    return 0;
}

int writeFile(HANDLE file, const std::vector<BYTE>& bytes, bool setMode, DWORD mode) {
    DWORD written = 0;
    const auto size = static_cast<DWORD>(bytes.size());
    if (!SetEndOfFile(file) || (size > 0 && (!WriteFile(file, bytes.data(), size, &written, nullptr) || written != size))) return 1;
    if (setMode) {
        FILE_BASIC_INFO info{};
        if (!GetFileInformationByHandleEx(file, FileBasicInfo, &info, sizeof(info))) return 1;
        if (mode & 0200) {
            info.FileAttributes &= ~FILE_ATTRIBUTE_READONLY;
            if (info.FileAttributes == 0) info.FileAttributes = FILE_ATTRIBUTE_NORMAL;
        } else {
            info.FileAttributes = (info.FileAttributes & ~FILE_ATTRIBUTE_NORMAL) | FILE_ATTRIBUTE_READONLY;
        }
        if (!SetFileInformationByHandle(file, FileBasicInfo, &info, sizeof(info))) return 1;
    }
    std::cout << "{\"ok\":true}";
    return 0;
}
} // namespace

int main(int argc, char** argv) {
    if (argc != 2 || _setmode(_fileno(stdin), _O_BINARY) == -1) return 1;
    const std::string_view action(argv[1]);
    const bool writing = action == "fs-write";
    if (!writing && action != "fs-read" && action != "identify") return 1;

    std::string input(inputLimit + 1, '\0');
    const size_t size = fread(input.data(), 1, input.size(), stdin);
    if (ferror(stdin) || size > inputLimit) return 1;
    input.resize(size);
    std::string_view remaining(input);
    const auto field = [&]() {
        const size_t newline = remaining.find('\n');
        const auto value = remaining.substr(0, newline);
        remaining.remove_prefix(newline == std::string_view::npos ? remaining.size() : newline + 1);
        return value;
    };

    // The worker sends the root, identity, relative path and operation fields over stdin.
    const auto root = wide(field());
    auto directories = approvedRoot(root);
    if (directories.empty()) return action == "identify" ? 2 : 1;
    const auto id = identity(directories.back().get());
    if (id.empty()) return action == "identify" ? 2 : 1;
    if (action == "identify") {
        if (!remaining.empty()) return 1;
        std::cout << id;
        return 0;
    }
    if (id != field()) return 1;

    const auto relativePath = wide(field());
    const auto names = components(relativePath);
    if (names.empty()) return 1;
    const auto setting = field();
    const bool setMode = writing && setting != "-";
    DWORD value = 0;
    std::vector<BYTE> bytes;
    if (writing) {
        if ((setMode && !number(setting, 0777, value)) || !decode(std::string(remaining), bytes)) return 1;
    } else if (!remaining.empty() || !number(setting, fileLimit, value)) {
        return 1;
    }
    NTSTATUS status{};
    if (!descend(directories, names, names.size() - 1, status)) return reportOpenFailure(status, writing);
    const auto file = openRelative(directories.back().get(), names.back(), false, writing, setMode, status);
    if (!file) return reportOpenFailure(status, writing);
    BY_HANDLE_FILE_INFORMATION info{};
    if (!attributes(file.get(), false, info) || info.nNumberOfLinks != 1 || !hasExactName(file.get(), names.back())) return 1;
    return writing ? writeFile(file.get(), bytes, setMode, value) : readFile(file.get(), value, info);
}
