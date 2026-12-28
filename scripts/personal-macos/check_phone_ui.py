"""Check the visible HAPI dispatch card on a paired simulator without approving actions."""
import argparse
import json
import subprocess
import time


def visible_card(nodes, marker, action):
    def labels(items):
        for item in items:
            frame = item.get('frame', {})
            if 0 < frame.get('y', -1) < 240:
                yield item.get('role'), item.get('AXLabel') or ''
            yield from labels(item.get('children') or [])

    top = list(labels(nodes))
    return ('AXButton', action) in top and any(
        role == 'AXStaticText' and label.startswith('调度 ') and marker in label
        for role, label in top
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('udid')
    parser.add_argument('marker', help='Task short ID or unique title prefix')
    parser.add_argument('action', choices=['查看并审批', '查看差异与验收', '查看详情'])
    args = parser.parse_args()
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        ui = subprocess.check_output(['axe', 'describe-ui', '--udid', args.udid], timeout=30)
        if visible_card(json.loads(ui), args.marker, args.action):
            print('Found matching dispatch card')
            break
        time.sleep(3)
    else:
        raise SystemExit('Dispatch card not found')
