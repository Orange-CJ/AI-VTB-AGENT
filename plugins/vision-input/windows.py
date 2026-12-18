"""Only capture an explicitly selected Win32 window. Never fall back to desktop pixels."""
import ctypes as ct
from ctypes import wintypes as w
import struct

user = ct.WinDLL('user32', use_last_error=True)
Visitor = ct.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
user.EnumWindows.argtypes = [Visitor, w.LPARAM]
user.GetWindowThreadProcessId.argtypes = [w.HWND, ct.POINTER(w.DWORD)]
user.GetWindowThreadProcessId.restype = w.DWORD
user.GetWindowTextW.argtypes = [w.HWND, w.LPWSTR, ct.c_int]
user.IsWindowVisible.argtypes = [w.HWND]
user.IsIconic.argtypes = [w.HWND]
user.GetClientRect.argtypes = [w.HWND, ct.POINTER(w.RECT)]
user.PrintWindow.argtypes = [w.HWND, w.HDC, w.UINT]
gdi = ct.WinDLL('gdi32', use_last_error=True)
gdi.CreateCompatibleDC.argtypes = [w.HDC]
gdi.CreateCompatibleDC.restype = w.HDC
gdi.CreateDIBSection.argtypes = [w.HDC, w.LPVOID, w.UINT, ct.POINTER(w.LPVOID), w.HANDLE, w.DWORD]
gdi.CreateDIBSection.restype = w.HBITMAP
gdi.SelectObject.argtypes = [w.HDC, w.HGDIOBJ]
gdi.SelectObject.restype = w.HGDIOBJ
gdi.DeleteObject.argtypes = [w.HGDIOBJ]
gdi.DeleteDC.argtypes = [w.HDC]


def owner(hwnd):
    pid = w.DWORD()
    tid = user.GetWindowThreadProcessId(hwnd, ct.byref(pid))
    return pid.value, tid


def windows():
    result = {}

    @Visitor
    def visit(hwnd, _):
        if len(result) < 64 and user.IsWindowVisible(hwnd) and not user.IsIconic(hwnd):
            title = ct.create_unicode_buffer(121)
            pid, tid = owner(hwnd)
            if pid and tid and user.GetWindowTextW(hwnd, title, len(title)):
                name = title.value.encode('utf8', 'replace').decode()
                result[f'{hwnd}-{pid}-{tid}'] = ((hwnd, pid, tid), name)
        return True

    if not user.EnumWindows(visit, 0):
        raise ct.WinError(ct.get_last_error())
    return result


def visible(target):
    hwnd, pid, tid = target
    if not hwnd or owner(hwnd) != (pid, tid):
        raise RuntimeError('窗口已关闭，请重新选择。')
    return bool(user.IsWindowVisible(hwnd) and not user.IsIconic(hwnd))


def capture(target, size):
    from PIL import Image
    bounds = w.RECT()
    hwnd = target[0]
    if not visible(target) or not user.GetClientRect(hwnd, ct.byref(bounds)):
        return None
    width, height = bounds.right, bounds.bottom
    if min(width, height) < 1 or width * height > 16_777_216:
        return None
    # Top-down 32-bit BI_RGB. Ask the window to render its client area into a
    # private bitmap, even when another application is covering the window.
    header = struct.pack('<IiiHH6I', 40, width, -height, 1, 32, 0, 0, 0, 0, 0, 0)
    pixels = w.LPVOID()
    dc = gdi.CreateCompatibleDC(None)
    if not dc:
        raise ct.WinError(ct.get_last_error())
    bitmap = previous = None
    try:
        bitmap = gdi.CreateDIBSection(dc, header, 0, ct.byref(pixels), None, 0)
        if not bitmap:
            raise ct.WinError(ct.get_last_error())
        previous = gdi.SelectObject(dc, bitmap)
        if not previous or not user.PrintWindow(hwnd, dc, 3) or not visible(target):
            return None
        gdi.GdiFlush()
        image = Image.frombytes('RGB', (width, height), ct.string_at(pixels, width * height * 4), 'raw', 'BGRX')
    finally:
        if previous:
            gdi.SelectObject(dc, previous)
        if bitmap:
            gdi.DeleteObject(bitmap)
        gdi.DeleteDC(dc)
    image.thumbnail(size)
    return image if image.getbbox() else None
