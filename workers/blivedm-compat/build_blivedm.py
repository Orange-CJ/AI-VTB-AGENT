"""Build the pinned blivedm sources with the dependency metadata next to this file."""
import os
import shutil
import subprocess
import tempfile
from contextlib import chdir
from pathlib import Path

from pdm import backend

SOURCE = 'https://github.com/xfgryujk/blivedm.git'
REVISION = '3bf17fe862b8c2fc6bc04c81c3f0c5db95de93d6'


def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):
    wheel = str(Path(wheel_directory).resolve())
    metadata = str(Path(metadata_directory).resolve()) if metadata_directory else None
    # A caller running under a Git hook may still point Git at its own index.
    env = os.environ.copy()
    for key in ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY'):
        env.pop(key, None)

    with tempfile.TemporaryDirectory(prefix='blivedm-') as tmp, chdir(tmp):
        subprocess.run(['git', 'init', '--quiet'], env=env, check=True)
        subprocess.run(['git', 'fetch', '--quiet', '--depth=1', '--no-tags', SOURCE, REVISION], env=env, check=True)
        subprocess.run(['git', '-c', 'core.autocrlf=false', 'checkout', '--quiet', REVISION, '--',
                        'blivedm', 'LICENSE'], env=env, check=True)
        shutil.copyfile(Path(__file__).with_name('pyproject.toml'), 'pyproject.toml')
        return backend.build_wheel(wheel, config_settings, metadata)
