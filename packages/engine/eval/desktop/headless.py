import base64
import json
import re
import sys
from pathlib import Path

from playwright.sync_api import Error, sync_playwright


def perform(page, action):
    kind = action['kind']
    if kind == 'press' and action['key'] in ('Enter', 'Tab', 'Space', 'Escape', 'ArrowUp', 'ArrowDown'):
        return page.keyboard.press(action['key'])
    if kind == 'scroll':
        offset = action['pixels'] * (-1 if action['direction'] in ('up', 'left') else 1)
        return page.mouse.wheel(offset, 0) if action['direction'] in ('left', 'right') else page.mouse.wheel(0, offset)
    if kind == 'pause':
        return page.wait_for_timeout(action['ms'])
    target = action.get('at', {})
    if kind == 'click' and 'x' in target and 'y' in target:
        return page.mouse.click(target['x'], target['y'])
    ref = target.get('ref', '')
    if not re.fullmatch(r'e[0-9]+', ref):
        raise ValueError('unsupported')
    control = page.locator('aria-ref=' + ref)
    if kind in ('click', 'hover', 'check', 'uncheck'):
        return getattr(control, kind)()
    if kind == 'fill':
        return control.fill(action['text'])
    if kind == 'select':
        return control.select_option(label=action['value'])
    raise ValueError('unsupported')


def reply(page, command):
    if command['op'] == 'capture':
        image = page.screenshot(type='jpeg', quality=70)
        return {'data': base64.b64encode(image).decode('ascii')}
    if command['op'] == 'act':
        perform(page, command['action'])
    output = page.locator('output')
    return {'text': page.aria_snapshot(mode='ai'), 'receipt': output.inner_text() if output.is_visible() else ''}


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel='chrome', headless=True, timeout=10000)
    try:
        page = browser.new_page(offline=True, service_workers='block', viewport={'width': 1024, 'height': 720})
        page.set_default_timeout(1500)
        page.set_content(Path(__file__).with_name('fixtures').joinpath('workbench.html').read_text(encoding='utf-8'))
        page.evaluate('task => { document.getElementById(task).hidden = false; if (task === "filter") filterBy("Todos"); }', sys.argv[1])
        print(json.dumps({'version': browser.version}), flush=True)
        for line in sys.stdin:
            try:
                result = reply(page, json.loads(line))
            except (Error, ValueError, KeyError):
                result = {'error': 'action_failed'}
            print(json.dumps(result), flush=True)
    finally:
        browser.close()
