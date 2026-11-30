"""Regenerate vectors/evidence.json from protocol's own guard, Safes and signed conduits.

Usage: evidence-vectors.py [--check] /path/to/protocol

Copies SdkEvidenceVectors.t.sol into the checkout's contracts/safe-guard/test, runs it and removes it, so use
a checkout that can be touched (CI's, or a copy) with its submodules. The test records the guard's logs and the
contract reads ts/test/evidence.test.ts replays, and itself delivers the recovered evidence to a source
transmitter and a receiver. `--check` fails if the committed file differs from what the checkout produces.
"""
import json, pathlib, shutil, subprocess, sys

root = pathlib.Path(__file__).resolve().parents[1]
TEST = 'SdkEvidenceVectors.t.sol'
OUTPUT = 'vectors/evidence.json'


def run(protocol):
    project = protocol / 'contracts/safe-guard'
    target = project / 'test' / TEST
    shutil.copyfile(root / 'scripts' / TEST, target)
    forge = shutil.which('forge') or str(pathlib.Path.home() / '.foundry/bin/forge')
    try:
        done = subprocess.run(
            [forge, 'test', '--match-path', 'test/' + TEST, '--match-test', 'test_sdkEvidenceVectors', '--json', '-vv'],
            cwd=project, capture_output=True, text=True,
        )
    finally:
        target.unlink()
    try:
        suites = json.loads(done.stdout)
        (result,) = [t for suite in suites.values() for t in suite['test_results'].values()]
    except (ValueError, KeyError):
        raise SystemExit('forge test produced no result:\n' + done.stdout + done.stderr)
    if result['status'] != 'Success':
        raise SystemExit('the vector test failed: ' + str(result.get('reason')))
    return result['decoded_logs']


def generate(protocol):
    revision = subprocess.check_output(['git', '-C', str(protocol), 'rev-parse', 'HEAD'], text=True).strip()
    vector = {'revision': revision, 'values': {}, 'logs': [], 'calls': []}
    for line in run(protocol):
        kind, *fields = line.split(' ')
        if kind == 'value':
            name, value = fields
            vector['values'][name] = value
        elif kind == 'log':
            block, index, topics, data = fields
            vector['logs'].append(
                {'blockNumber': int(block), 'logIndex': int(index), 'topics': topics.split(','), 'data': data})
        elif kind == 'call':
            to, data, ok, result = fields
            vector['calls'].append({'to': to, 'data': data, 'ok': ok == '1', 'result': result})
    if not (vector['values'] and vector['logs'] and vector['calls']):
        raise SystemExit('the vector test recorded no values, logs or calls')
    return json.dumps(vector, indent=1) + '\n'


if __name__ == '__main__':
    args = [a for a in sys.argv[1:] if a != '--check']
    if len(args) != 1:
        raise SystemExit(__doc__)
    text = generate(pathlib.Path(args[0]).resolve())
    path = root / OUTPUT
    if '--check' in sys.argv:
        if not path.exists() or path.read_text() != text:
            raise SystemExit('Out of date with the protocol checkout: ' + OUTPUT)
        print(OUTPUT + ' matches the protocol checkout')
    else:
        path.write_text(text)
