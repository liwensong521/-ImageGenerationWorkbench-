"""Create, verify and launch a Windows portable archive using isolated data."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

release, evidence = (Path(arg).resolve() for arg in sys.argv[1:])
assert release.is_dir()
evidence.mkdir(parents=True, exist_ok=True)
archive_path = release.with_suffix('.zip')
assert not archive_path.exists(), f'Refusing to overwrite {archive_path}'
probe = Path(__file__).with_name('verify-packaged-startup.cjs').resolve()


def digest(stream):
    value = hashlib.sha256()
    while chunk := stream.read(8 * 1024 * 1024):
        value.update(chunk)
    return value.hexdigest()


manifest = []
with zipfile.ZipFile(archive_path, 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
    for directory, directories, filenames in os.walk(release):
        directories.sort()
        for name in sorted(filenames):
            file = Path(directory) / name
            assert not file.is_symlink(), f'Unexpected symlink: {file}'
            assert file.suffix.lower() not in ('.sqlite', '.enc'), f'User data found: {file}'
            entry = file.relative_to(release.parent).as_posix()
            with file.open('rb') as stream:
                sha = digest(stream)
            manifest.append({'path': entry, 'bytes': file.stat().st_size, 'sha256': sha})
            archive.write(file, entry)
with zipfile.ZipFile(archive_path, 'r') as archive:
    assert len(archive.infolist()) == len(manifest)
    assert len(set(archive.namelist())) == len(manifest)
    for item in manifest:
        info = archive.getinfo(item['path'])
        assert info.file_size == item['bytes'], item['path']
        with archive.open(info, 'r') as stream:
            assert digest(stream) == item['sha256'], item['path']
with archive_path.open('rb') as stream:
    archive_sha = digest(stream)
result = {'archive': str(archive_path), 'bytes': archive_path.stat().st_size, 'sha256': archive_sha,
          'files': len(manifest), 'crcAndEveryFileSha256Passed': True}
(evidence / 'release-files.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
(evidence / 'zip-verification.json').write_text(json.dumps(result, indent=2), encoding='utf-8')
archive_path.with_suffix('.zip.sha256').write_text(f'{archive_sha}  {archive_path.name}\n', encoding='utf-8')
print(json.dumps(result), flush=True)

# Extract directly below the delivery directory, just as a user does. Staging
# elsewhere and moving here preserves different ACLs and can hide startup bugs.
extracted = Path(tempfile.mkdtemp(prefix='.verify-archive-', dir=release.parent))
assert extracted.parent == release.parent and extracted.name.startswith('.verify-archive-')
target = extracted / release.name
try:
    with zipfile.ZipFile(archive_path, 'r') as archive:
        assert all(item.startswith(release.name + '/') and '..' not in Path(item).parts for item in archive.namelist())
        archive.extractall(extracted)
    for item in manifest:
        file = target / Path(item['path']).relative_to(release.name)
        with file.open('rb') as stream:
            assert digest(stream) == item['sha256'], str(file)
    env = dict(os.environ, WORKBENCH_PROBE_RELEASE=str(target),
               WORKBENCH_PROBE_EVIDENCE=str(evidence / 'archive-roundtrip'))
    launched = subprocess.run(['node', str(probe)], env=env, encoding='utf-8',
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=120)
    (evidence / 'archive-roundtrip-launch.json').write_text(json.dumps({
        'exitCode': launched.returncode, 'stdout': launched.stdout, 'stderr': launched.stderr,
        'extractedFilesMatch': True, 'extractedDirectlyInDeliveryParent': True
    }, indent=2), encoding='utf-8')
    print(launched.stdout, flush=True)
    assert launched.returncode == 0, launched.stderr
finally:
    shutil.rmtree(extracted)
print('Archive verification, direct extracted launch and cleanup PASS.', flush=True)
