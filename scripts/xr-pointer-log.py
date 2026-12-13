#!/usr/bin/env python3
"""Print fresh QuestDrop pointer samples from the Mac's loopback diagnostics."""

import argparse
import datetime
import json
import math
import time
import urllib.request


def numbers(values, count):
    if values is None:
        return None
    if (not isinstance(values, list) or len(values) != count or
            any(type(value) not in (float, int) or not math.isfinite(value) for value in values)):
        raise ValueError('Invalid coordinates')
    return values


def choice(value, options):
    if value not in options:
        raise ValueError('Unknown pointer value')
    return value


def delta(point, reference):
    return [round(a - b, 1) for a, b in zip(point, reference)] if point and reference else None


def decode(verdict):
    if not verdict.startswith('XRAY '):
        return None
    sample, surface, panel, hover, grip, gap, pointers, views, menu_pixels = json.loads(verdict.partition('\n')[0][5:])
    numbers([sample, hover, grip, gap], 4)
    result = {'frameMs': sample, 'menuLayer': choice(surface, ('quad', 'shared', 'scene', 'scene-video')),
              'panel': choice(panel, ('main', 'screen', 'subtitles', 'sound')),
              'highlightedButton': hover, 'highlightedGrip': grip, 'submittedGapMm': gap,
              'menuViewportAndCanvas': numbers(menu_pixels, 6), 'pointers': [], 'eyes': []}
    for side, kind, area, tip, hit, drawn, index, box, inside in pointers[:2]:
        numbers([index], 1)
        tip, hit, drawn, box = numbers(tip, 2), numbers(hit, 2), numbers(drawn, 2), numbers(box, 4)
        edge = ([max(box[0], min(hit[0], box[0] + box[2])), max(box[1], min(hit[1], box[1] + box[3]))]
                if hit and box else None)
        result['pointers'].append({
            'side': choice(side, ('L', 'R', '-')), 'source': choice(kind, ('hand', 'controller', 'transient')),
            'space': choice(area, ('menu', 'grip')), 'tipOnMoviePlane': tip,
            'intersection': hit, 'drawnTipInTargetSpace': drawn, 'drawnMinusIntersection': delta(drawn, hit),
            'targetIndex': index, 'targetBox': box, 'intersectionMinusBox': delta(hit, edge), 'hit': inside is True,
            'highlighted': index >= 0 and index == (grip if area == 'grip' else hover),
        })
    for side, viewport, tips, *probe in views[:2]:
        projected = [numbers(tip, 2) for tip in tips[:2]]
        eye = {'eye': choice(side, ('L', 'R', '-')), 'viewport': numbers(viewport, 4), 'tipsInViewport': projected}
        if probe:
            observed = [numbers(tip, 2) for tip in probe[0][:2]]
            eye.update(pixelTips=observed, pixelMinusProjection=[delta(actual, expected)
                       for actual, expected in zip(observed, projected)])
        result['eyes'].append(eye)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--port', type=int, default=43210)
    parser.add_argument('--seconds', type=float, help='Stop recording after this many seconds')
    args = parser.parse_args()
    deadline = None if args.seconds is None else time.monotonic() + args.seconds
    seen = {}
    while deadline is None or time.monotonic() < deadline:
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{args.port}/api/diagnostics', timeout=2) as response:
                receivers = json.load(response)['receivers']
        except (OSError, ValueError, KeyError):
            receivers = []
        fresh = {}
        for receiver in receivers:
            if receiver.get('ageSeconds') is None or receiver['ageSeconds'] > 3 or not receiver.get('online'):
                continue
            verdict = (receiver.get('measurements') or {}).get('verdict', '')
            identifier = receiver['id']
            line = verdict.partition('\n')[0]
            fresh[identifier] = line
            if seen.get(identifier) == line:
                continue
            try:
                sample = decode(line)
            except (ValueError, TypeError, OverflowError):
                continue
            if sample is not None:
                sample['recordedAt'] = datetime.datetime.now().astimezone().isoformat(timespec='seconds')
                print(json.dumps(sample), flush=True)
        seen = fresh
        time.sleep(0.25)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
