"""Lock a physical local Windows checkout while the owner verifies admission."""
import ctypes
from ctypes import wintypes
from pathlib import Path
import re
import sys


FILE_LIST_DIRECTORY = 0x0001
FILE_READ_ATTRIBUTES = 0x0080
FILE_SHARE_READ = 0x0001
OPEN_EXISTING = 3
FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
FILE_FLAG_BACKUP_SEMANTICS = 0x02000000


class AttributeTagInfo(ctypes.Structure):
    _fields_ = [('attributes', wintypes.DWORD), ('reparse_tag', wintypes.DWORD)]


class FileIdInfo(ctypes.Structure):
    _fields_ = [('volume', ctypes.c_uint64), ('identifier', ctypes.c_ubyte * 16)]


def lock_checkout(value, handles):
    """Hold directory handles without delete sharing until the caller closes its stack."""
    path = Path(value)
    if (sys.platform != 'win32' or str(path) != value or not path.is_absolute()
            or not re.fullmatch(r'[A-Za-z]:', path.drive) or '..' in path.parts):
        raise ValueError('A physical local Windows checkout is required')

    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel.GetDriveTypeW.argtypes = [wintypes.LPCWSTR]
    kernel.GetDriveTypeW.restype = wintypes.UINT
    if kernel.GetDriveTypeW(path.anchor) != 3:  # DRIVE_FIXED
        raise ValueError('The checkout must be on a fixed local volume')
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
                                   wintypes.LPVOID, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.GetFileInformationByHandleEx.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
    kernel.GetFileInformationByHandleEx.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL

    def information(handle, category, record):
        if not kernel.GetFileInformationByHandleEx(handle, category, ctypes.byref(record), ctypes.sizeof(record)):
            raise ctypes.WinError(ctypes.get_last_error())
        return record

    # Metadata-only access does not enforce rename sharing on Windows. Directory
    # read access makes the share mode effective while keeping the handle read-only.
    # Hold every component through commit and refuse links before opening the next one.
    for component in (*reversed(path.parents), path):
        handle = kernel.CreateFileW(str(component), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES,
                                    FILE_SHARE_READ, None, OPEN_EXISTING,
                                    FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, None)
        if handle == wintypes.HANDLE(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        handles.callback(kernel.CloseHandle, handle)
        attrs = information(handle, 9, AttributeTagInfo()).attributes  # FileAttributeTagInfo
        if not attrs & 0x10 or attrs & 0x400:  # FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT
            raise ValueError('The checkout is a reparse point or is not a directory')
    if str(path.resolve(strict=True)) != value:
        raise ValueError('The checkout path is not canonical')
    identity = information(handle, 18, FileIdInfo())  # FileIdInfo
    identifier = bytes(identity.identifier)
    if not identity.volume or not any(identifier):
        raise ValueError('The checkout volume did not provide a stable file identity')
    return f'{identity.volume:016x}:{identifier.hex()}'
