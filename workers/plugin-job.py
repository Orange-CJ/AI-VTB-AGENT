"""Own one Windows plugin generation. Only the supervisor holds the job handle."""
import _thread
import ctypes as ct
from ctypes.wintypes import BOOL, DWORD, HANDLE
import errno
import filecmp
import os
import shutil
import subprocess
import sys


# JOBOBJECT_EXTENDED_LIMIT_INFORMATION, including the six IO_COUNTERS.
class JobLimits(ct.Structure):
    _fields_ = [
        ('time_limits', ct.c_longlong * 2), ('flags', DWORD),
        ('working_set', ct.c_size_t * 2), ('active_limit', DWORD),
        ('affinity', ct.c_size_t), ('priority', DWORD), ('scheduling', DWORD),
        ('io', ct.c_ulonglong * 6), ('memory', ct.c_size_t * 4),
    ]


def own_generation():
    kernel = ct.WinDLL('kernel32', use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ct.c_void_p, ct.c_wchar_p]
    kernel.CreateJobObjectW.restype = HANDLE
    kernel.SetInformationJobObject.argtypes = [HANDLE, ct.c_int, ct.c_void_p, DWORD]
    kernel.SetInformationJobObject.restype = BOOL
    kernel.AssignProcessToJobObject.argtypes = [HANDLE, HANDLE]
    kernel.AssignProcessToJobObject.restype = BOOL
    kernel.GetCurrentProcess.restype = HANDLE
    limits = JobLimits()
    limits.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    job = kernel.CreateJobObjectW(None, None)
    extended_limit_information = 9  # JobObjectExtendedLimitInformation
    if not job or not kernel.SetInformationJobObject(job, extended_limit_information, ct.byref(limits), ct.sizeof(limits)):
        raise ct.WinError(ct.get_last_error())
    # Enrol before Popen. There is no post-spawn race or PID lookup. The handle
    # is non-inheritable and deliberately stays open until this process exits.
    if not kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess()):
        raise ct.WinError(ct.get_last_error())


def watch_owner():
    try:
        os.read(3, 1)  # Dedicated control pipe. Kernel exit also closes this end.
    finally:
        os._exit(1)


def venv_base(command):
    # The Windows CPython redirector holds the inherited pipes while it waits.
    # Only bypass a verified copy of the interpreter's own venv launcher.
    scripts, name = os.path.split(os.path.abspath(command))
    if name.lower() != 'python.exe' or os.path.basename(scripts).lower() != 'scripts':
        return None
    config = os.path.join(os.path.dirname(scripts), 'pyvenv.cfg')
    if not os.path.isfile(config):
        return None
    try:
        with open(config, encoding='utf-8', errors='replace') as settings:
            for line in settings:
                key, sep, home = line.partition('=')
                if sep and key.strip().lower() == 'home':
                    break
            else:
                return None
        home = home.strip()
        base = os.path.join(home, 'python.exe')
        if not os.path.isabs(home) or not os.path.isfile(base):
            return None
        for launcher in ('Lib/venv/scripts/nt/python.exe', 'Lib/venv/scripts/nt/venvlauncher.exe', 'venvlauncher.exe'):
            template = os.path.join(home, launcher)
            if os.path.isfile(template) and filecmp.cmp(command, template, shallow=False):
                return base
    except OSError as error:
        # Detection is optional. Let the configured interpreter report any real launch failure.
        print(f'Cannot verify venv launcher (errno {error.errno}), using configured interpreter', file=sys.stderr)
    return None


def main():
    try:
        own_generation()
    except OSError as error:
        os.write(3, f'job error {error.winerror}\n'.encode('ascii'))
        sys.exit(1)
    try:
        # CreateProcess searches the supervisor's own directory before PATH.
        # Resolve bare commands first so an activated venv still wins.
        command, *args = sys.argv[1:]
        if not os.path.dirname(command):
            command = shutil.which(command)
            if not command:
                raise FileNotFoundError(errno.ENOENT, 'plugin interpreter not found')
        elif os.path.basename(command).lower() == 'python' and os.path.isfile(command + '.exe'):
            command += '.exe'
        if command.lower().endswith(('.cmd', '.bat')):
            raise OSError(errno.EINVAL, 'plugin interpreter must be an executable')
        base = venv_base(command)
        # Pass the same environment marker as the redirector, only to the plugin.
        env = dict(os.environ, __PYVENV_LAUNCHER__=os.path.abspath(command)) if base else None
        plugin = subprocess.Popen([command, *args], executable=base, env=env, stdin=0, stdout=1, stderr=2, close_fds=True,
                                  creationflags=subprocess.CREATE_NO_WINDOW)
    except OSError as error:
        code = errno.errorcode.get(error.errno, 'UNKNOWN')
        os.write(3, f'Error: spawn plugin {code}\n'.encode('ascii'))
        sys.exit(1)
    os.write(3, f'{plugin.pid}\n'.encode('ascii'))
    _thread.start_new_thread(watch_owner, ())
    # Leave the original pipes solely to the plugin so EOF remains observable.
    for fd in (0, 1, 2):
        os.close(fd)
    os._exit(ct.c_int(plugin.wait()).value)


if __name__ == '__main__':
    main()
