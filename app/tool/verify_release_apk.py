#!/usr/bin/env python3
"""Reject Flutter APKs that package an engine without its AOT application."""
import argparse
from pathlib import Path
import struct
import zipfile


def verify(path):
    machines = {'armeabi-v7a': 40, 'arm64-v8a': 183, 'x86_64': 62}
    with zipfile.ZipFile(path) as apk:
        names = set(apk.namelist())
        abis = sorted(name.split('/')[1] for name in names
                      if name.startswith('lib/') and name.endswith('/libflutter.so'))
        if not abis:
            raise ValueError('APK contains no Flutter engine')
        for abi in abis:
            name = f'lib/{abi}/libapp.so'
            if name not in names:
                raise ValueError(f'Missing {name}: this release will crash before Dart starts')
            with apk.open(name) as library:
                header = library.read(20)
            if len(header) < 20 or header[:4] != b'\x7fELF':
                raise ValueError(f'{name} is not an ELF library')
            endian = '<' if header[5] == 1 else '>'
            if abi in machines and struct.unpack(endian + 'H', header[18:20])[0] != machines[abi]:
                raise ValueError(f'{name} has the wrong CPU architecture')
        damaged = apk.testzip()
        if damaged:
            raise ValueError(f'APK checksum failure: {damaged}')
    return abis


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('apk', type=Path)
    args = parser.parse_args()
    try:
        print('PASS: Flutter engine and AOT application present for ' + ', '.join(verify(args.apk)))
    except (ValueError, OSError, zipfile.BadZipFile) as error:
        parser.exit(1, f'FAIL: {error}\n')
