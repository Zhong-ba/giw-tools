'''Unattended dataset update for hosted servers: prepare the newest data, riding out source outages.

Each run asks every selected source for its newest commit. A source that cannot be reached keeps the
snapshot already prepared from it, so one outage never blocks the other source's update or breaks the
site. Results go to `autoupdate-status.json` in the data folder, for the host's notification script.

Exit codes: 0 updated or nothing new, 75 done but a source was unreachable, 1 failed.
It never edits the profile: holding a source back uses a temporary copy beside it.
`setupData.py` is left alone on purpose, since it is part of the prepared datasets' version fingerprint.
'''
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys

import toolLog as report
from dataSource import (
    LATEST, REVISION_SETTINGS, SOURCES, cache_path, config_path, data_root, load_config, selected_revisions,
    selected_sources,
)

EXIT_DEGRADED = 75
STATUS_FILE = 'autoupdate-status.json'
# The folders each role is prepared from; a commit that changes none of them brings no new data.
DATA_PATHS = {'excel': ('ExcelBinOutput', 'TextMap'), 'binoutput': ('BinOutput',)}


def remote_head(source, timeout=60):
    '''Newest commit of a source's branch, or None when the source cannot be reached.'''
    spec = SOURCES[source]
    try:
        result = subprocess.run(['git', 'ls-remote', spec['url'], f'refs/heads/{spec["branch"]}'],
                                capture_output=True, text=True, timeout=timeout,
                                env=dict(os.environ, GIT_TERMINAL_PROMPT='0'))
    except (OSError, subprocess.TimeoutExpired):
        return None
    commit = result.stdout.split('\t', 1)[0].strip() if result.returncode == 0 else ''
    return commit if len(commit) == 40 else None


def commit_title(profile, source, commit):
    result = subprocess.run(['git', '--git-dir', str(cache_path(profile, source) / 'repository.git'),
                             'log', '-1', '--format=%s', commit], capture_output=True, text=True, check=False)
    return result.stdout.strip().strip("'") if result.returncode == 0 else ''


def same_data(repository, old, new, paths):
    '''True when the two commits hold identical copies of every given folder (compared by Git tree hash).'''
    for path in paths:
        hashes = []
        for commit in (old, new):
            result = subprocess.run(['git', '--git-dir', str(repository), 'rev-parse', '--verify', '--quiet',
                                     f'{commit}:{path}'], capture_output=True, text=True, check=False)
            hashes.append(result.stdout.strip() if result.returncode == 0 else None)
        if hashes[0] != hashes[1]:
            return False
    return True


def plan(selected, ready, heads, readable_source):
    '''{role: commit to hold back at} and the reasons, for sources that cannot be reached.

    BinOutput from a scrambled source is decoded with the readable source's newest BinOutput, so it also
    waits while the readable source is unreachable.
    '''
    pins, reasons = {}, []
    for role, source in selected.items():
        if heads[source] is None:
            pins[role] = ready[role]['commit']
            reasons.append(f'{SOURCES[source]["label"]} is unreachable; keeping its prepared {role} data.')
    role = 'binoutput'
    if (role not in pins and selected[role] != readable_source and heads.get(readable_source, '') is None
            and heads[selected[role]] != ready[role]['commit']):
        pins[role] = ready[role]['commit']
        reasons.append(f'New BinOutput from {SOURCES[selected[role]]["label"]} waits until '
                       f'{SOURCES[readable_source]["label"]} is reachable to decode it.')
    return pins, reasons


def run(profile=None):
    import setupData

    profile = Path(profile).resolve() if profile is not None else config_path()
    root = data_root(profile)
    status = {'time': datetime.now(timezone.utc).isoformat(timespec='seconds'), 'result': 'failed',
              'unreachable': [], 'notes': [], 'warnings': 0, 'error': None, 'before': None, 'after': None}

    def describe(ready):
        return {role: {'source': item['source'], 'commit': item['commit'],
                       'title': commit_title(profile, item['source'], item['commit'])}
                for role, item in ready.items()} if ready else None

    def finish(code):
        status['warnings'] = report._state['warnings']
        root.mkdir(parents=True, exist_ok=True)
        temporary = root / f'{STATUS_FILE}.tmp'
        temporary.write_text(json.dumps(status, indent=2), encoding='utf-8')
        temporary.replace(root / STATUS_FILE)
        report.info(f'Auto-update result: {status["result"]}.')
        return code

    try:
        config = load_config(profile, require_prepared=False)
        selected, revisions = selected_sources(config), selected_revisions(config)
        if any(value != LATEST for value in revisions.values()):
            raise ValueError('Auto-update needs both sources to follow their latest revision.')
        ready_path = root / 'ready.json'
        ready = json.loads(ready_path.read_text(encoding='utf-8')) if ready_path.is_file() else None
        status['before'] = describe(ready)

        sources = set(selected.values()) | {setupData.READABLE_SOURCE}
        heads = {source: remote_head(source) for source in sorted(sources)}
        status['unreachable'] = [SOURCES[source]['label'] for source, head in heads.items() if head is None]
        if ready is None:
            if status['unreachable']:
                raise OSError(f'Cannot reach {", ".join(status["unreachable"])}, and nothing is prepared yet.')
            pins, reasons = {}, []
        else:
            pins, reasons = plan(selected, ready, heads, setupData.READABLE_SOURCE)
        for reason in reasons:
            report.warning(reason)
        status['notes'] = reasons

        # Commits that only touch other files (READMEs, .gitattributes) would prepare a duplicate snapshot.
        for role, source in selected.items():
            if (ready is None or role in pins or ready[role]['source'] != source
                    or heads[source] == ready[role]['commit']):
                continue
            repository, head = setupData.update_repository(profile, source)
            if same_data(repository, ready[role]['commit'], head, DATA_PATHS[role]):
                pins[role] = ready[role]['commit']
                report.info(f'{SOURCES[source]["label"]} commit {head[:8]} does not change the {role} data; '
                            'keeping the prepared snapshot.')

        wanted = {role: pins.get(role) or heads[source] for role, source in selected.items()}
        if ready and all(wanted[role] == ready[role]['commit'] and ready[role]['source'] == selected[role]
                         for role in selected):
            report.info('The prepared data is already the newest available.')
            status['result'] = 'unchanged'
            status['after'] = status['before']
            return finish(EXIT_DEGRADED if status['unreachable'] else 0)

        if pins:
            held = dict(config, **{REVISION_SETTINGS[role]: commit for role, commit in pins.items()})
            target = profile.with_name(f'.autoupdate-{os.getpid()}.json')
            target.write_text(json.dumps(held, indent=2), encoding='utf-8')
        else:
            target = profile
        try:
            setupData.prepare(target)
        finally:
            if target != profile:
                target.unlink(missing_ok=True)
        after = json.loads(ready_path.read_text(encoding='utf-8'))
        status['after'] = describe(after)
        status['result'] = 'updated' if after != ready else 'unchanged'
        return finish(EXIT_DEGRADED if status['unreachable'] else 0)
    except FileExistsError as error:
        status['result'], status['error'] = 'busy', str(error)
        report.warning(f'Skipped: another setup is running or was interrupted. {error}')
        return finish(1)
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        status['error'] = str(error)
        report.error(f'Auto-update failed: {error}')
        return finish(1)


def main():
    parser = argparse.ArgumentParser(description='Prepare the newest data unattended, holding back unreachable sources.')
    parser.add_argument('--config', type=Path, help='Configuration file (defaults to the active profile).')
    sys.exit(run(parser.parse_args().config))


if __name__ == '__main__':
    main()
