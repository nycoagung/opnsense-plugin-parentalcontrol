// The dashboard widget's switches (ParentalControl.js). Run:  node --test tests/WidgetTest.mjs
//
// After a switch is flicked the widget must show what the firewall now has, even when
// the change request gets no answer in time: the dashboard gives a request 5 seconds,
// sends it again, and then gives up, while the firewall may well have applied it.
import test from 'node:test';
import assert from 'node:assert/strict';

// --- what the dashboard provides, reduced to what the widget touches ----------
let answer;                 // (url, data, method) => a Promise, set per test
let calls;                  // every request the widget made
globalThis.BaseWidget = class {
    constructor(config) { this.config = config; }
    ajaxCall(url, data = {}, method = 'GET') {
        calls.push({ url, data, method });
        return answer(url, data, method);
    }
};
// jQuery: each selector records what the widget wrote to it; $('<div>').text(s).html()
// escapes, as the widget's _esc() relies on.
let page;
let focused;                // the selectors the widget gave the focus to
let handlers;               // 'click.parentalcontrol .pc-toggle' => the widget's handler
const node = (selector) => {
    const r = page[selector] || (page[selector] = { css: {} });
    const api = {
        0: undefined,
        html(v) {
            if (v === undefined) {
                return String(r.text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            }
            r.html = v; return api;
        },
        text(v) { if (v === undefined) return r.text; r.text = v; return api; },
        css(k, v) { r.css[k] = v; return api; },
        on(event, target, fn) { handlers[`${event} ${target}`] = fn; return api; }, off() { return api; },
        closest() { return node('(none)'); },
        attr() { return undefined; }, focus() { focused.push(selector); return api; },
    };
    return api;
};
// core's pop-up: what it was shown with, and closing it, by its button or by the widget
let dialogs;
globalThis.BootstrapDialog = {
    show(options) {
        const d = { options, open: true, close() { if (d.open) { d.open = false; options.onhidden(d); } } };
        dialogs.push(d);
        return d;
    },
};
// what the open pop-up holds now: as last drawn again, or as it was opened
const inDialog = () => page['.pc-dialog-body']?.html ?? dialogs.at(-1).options.message;
globalThis.document = {};
// a button the test presses stands in for the one clicked: $(this) reads its attributes
const button = (attrs) => ({ attr: (k) => attrs[k], data: (k) => attrs[`data-${k}`] });
globalThis.$ = (s) => s && s.attrs ? button(s.attrs) : node(s === globalThis.document ? '(document)' : s === '<div>' ? `<div>${Math.random()}` : s);

const ParentalControl = (await import('../src/opnsense/www/js/widgets/ParentalControl.js')).default;

const status = (blocked, override) => ({
    enabled: true, alias: 'NoInternet', in_alias: blocked ? 1 : 0,
    devices: [{ uuid: 'dev-1', name: 'Tablet-Example', address: '192.0.2.10', is_mac: false, resolved: '192.0.2.10',
                blocked, override, reason: blocked ? 'outside allowed hours' : 'override: allow' }],
});
const fresh = () => {
    page = {}; calls = []; handlers = {}; dialogs = []; focused = [];
    const w = new ParentalControl({});
    w.followUpMs = 5;           // the follow-up status read, without the wait
    return w;
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const methods = () => calls.map((c) => c.method);

test('a switch posts the override once, then shows the state the firewall reports', async () => {
    const w = fresh();
    answer = async (url) => (url.includes('setOverride') ? { result: 'saved', override: 'allow' } : status(false, 'allow'));
    await w._setOverride('dev-1', 'allow');
    assert.deepEqual(calls.map((c) => [c.method, c.url]), [
        ['POST', '/api/parentalcontrol/settings/setOverride/dev-1'],
        ['GET', '/api/parentalcontrol/service/status']]);
    assert.equal(JSON.parse(calls[0].data).override, 'allow');
    assert.match(page['.pc-body'].html, /title="Internet on,/);
    assert.match(page['.pc-body'].html, /override: allow/);
    assert.equal(page['.pc-msg small'].text, '0 addresses blocked via NoInternet');
    w.onWidgetClose();
});

test('when the change gets no answer in time, the widget still shows what the firewall has, and says so', async () => {
    const w = fresh();
    answer = async (url) => {
        if (url.includes('setOverride')) throw { textStatus: 'timeout' };
        return status(false, 'allow');      // the firewall applied it all the same
    };
    await w._setOverride('dev-1', 'allow');
    assert.deepEqual(calls.map((c) => c.method), ['POST', 'GET'], 'the status is read after the failed change');
    assert.match(page['.pc-body'].html, /title="Internet on,/, 'the row shows the state the firewall reports');
    assert.match(page['.pc-msg small'].text, /not confirmed/i, 'the note says the change was not confirmed');
    assert.match(page['.pc-msg small'].text, /what the firewall has now/i);
    w.onWidgetClose();
});

test('a change the firewall refuses is reported with its reason, and the status still read', async () => {
    const w = fresh();
    answer = async (url) => (url.includes('setOverride')
        ? { result: 'failed', message: 'unknown device' } : status(true, 'none'));
    await w._setOverride('dev-1', 'allow');
    assert.deepEqual(methods(), ['POST', 'GET']);
    assert.match(page['.pc-msg small'].text, /refused: unknown device/i);
    w.onWidgetClose();
});

test('when the status cannot be read either, the note does not claim to show the firewall', async () => {
    const w = fresh();
    answer = async () => { throw { textStatus: 'error' }; };
    await w._setOverride('dev-1', 'allow');
    assert.match(page['.pc-body'].html, /Unable to read status/);
    assert.match(page['.pc-msg small'].text, /not confirmed/i);
    assert.doesNotMatch(page['.pc-msg small'].text, /firewall has now/i);
    w.onWidgetClose();
});

test('the status is read again once the background sync has had time, so the block count catches up', async () => {
    const w = fresh();
    let synced = false;         // pf's table changes only when the background sync has run
    answer = async (url) => {
        if (url.includes('setOverride')) return { result: 'saved', override: 'block' };
        const s = status(true, 'block');
        s.in_alias = synced ? 1 : 0;
        return s;
    };
    await w._setOverride('dev-1', 'block');
    assert.equal(page['.pc-msg small'].text, '0 addresses blocked via NoInternet');
    synced = true;
    await pause(30);
    assert.deepEqual(methods(), ['POST', 'GET', 'GET'], 'one more status read after the change');
    assert.equal(page['.pc-msg small'].text, '1 address blocked via NoInternet');
    w.onWidgetClose();
});

test('closing the widget cancels the follow-up status read', async () => {
    const w = fresh();
    answer = async (url) => (url.includes('setOverride') ? { result: 'saved', override: 'allow' } : status(false, 'allow'));
    await w._setOverride('dev-1', 'allow');
    w.onWidgetClose();
    await pause(30);
    assert.deepEqual(methods(), ['POST', 'GET']);
});

test('the loading cover is taken down when the change and the refresh are done', async () => {
    const w = fresh();
    answer = async (url) => { if (url.includes('setOverride')) throw { textStatus: 'error' }; return status(true, 'none'); };
    await w._setOverride('dev-1', 'block');
    assert.equal(w._n, 0);
    assert.equal(page['.pc-loading'].css.display, 'none');
    w.onWidgetClose();
});

// --- the messaging and gaming switches -------------------------------------------
const device = (set) => ({ uuid: 'dev-1', name: 'Tablet-Example', address: '192.0.2.10', is_mac: false,
    resolved: '192.0.2.10', blocked: false, setting_blocks: false, override: 'none', reason: 'within allowed hours',
    messaging: 'off', messaging_override: 'none', messaging_blocked: false, messaging_reason: 'messaging allowed',
    messaging_setting_blocks: false,
    gaming: 'off', gaming_override: 'none', gaming_blocked: false, gaming_reason: 'gaming allowed',
    gaming_setting_blocks: false, ...set });
const buttonsIn = (html) => [...html.matchAll(/<button\s([^>]*)>(.*?)<\/button>/gs)].map(([, attrs, inner]) => ({
    attrs: Object.fromEntries([...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v])),
    inner, label: inner.replace(/<[^>]*>/g, '').trim() }));
const open = () => handlers['click.parentalcontrol .pc-open'].call(buttonsIn(page['.pc-body'].html)[0]);
// the widget showing one device with its pop-up open, and the pop-up's buttons in page order
const showing = async (set, rest = {}) => {
    const w = fresh();
    answer = async (url) => (url.includes('setOverride') ? { result: 'saved' }
        : { ...status(false, 'none'), devices: [device(set)], ...rest });
    await w.onMarkupRendered();
    open();
    const buttons = buttonsIn(inDialog());
    return { w, buttons, toggles: buttons.filter((b) => /pc-toggle/.test(b.attrs.class)),
             clocks: buttons.filter((b) => /pc-auto/.test(b.attrs.class)) };
};
const press = async (b) => {
    calls = [];
    await handlers[`click.parentalcontrol .${/pc-auto/.test(b.attrs.class) ? 'pc-auto' : 'pc-toggle'}`].call(b);
    return { url: calls[0].url, ...JSON.parse(calls[0].data) };
};
const sent = (name, override) => ({ url: '/api/parentalcontrol/settings/setOverride/dev-1', switch: name, override });

test('a row has one button, which shows the three states and opens the switches', async () => {
    const { w } = await showing({ name: 'Tablet "A" <b>', messaging: 'on', messaging_blocked: true });
    const rows = buttonsIn(page['.pc-body'].html);
    assert.equal(rows.length, 1);
    assert.match(rows[0].attrs.class, /pc-open/);
    assert.equal(rows[0].attrs.title, 'Internet on, messaging off, gaming on - change');
    assert.equal(rows[0].attrs['aria-label'], rows[0].attrs.title);
    assert.deepEqual([...rows[0].inner.matchAll(/<i class="fa (fa-[a-z]+) fa-fw (text-[a-z]+)"/g)].map((m) => [m[1], m[2]]),
        [['fa-globe', 'text-success'], ['fa-comment', 'text-danger'], ['fa-gamepad', 'text-success']]);
    assert.match(rows[0].inner, /fa-comment[^>]*><\/i><i class="fa fa-slash/, 'struck through, for who cannot tell red from green');
    assert.equal(rows[0].inner.match(/fa-slash/g).length, 1);
    assert.match(page['.pc-body'].html, /<td class="pc-state"[^>]*>\s*<small>within allowed hours</);
    assert.equal(dialogs.length, 1);
    assert.equal(dialogs[0].options.title, 'Tablet &quot;A&quot; &lt;b&gt;', 'the pop-up takes its title as HTML');
    assert.equal(dialogs[0].options.nl2br, false);
    w.onWidgetClose();
});

test('the pop-up has an internet, a messaging and a gaming switch, each with its own state and why', async () => {
    const { w, toggles } = await showing({ messaging: 'on', messaging_blocked: true, messaging_reason: 'messaging always blocked' });
    assert.deepEqual(toggles.map((b) => [b.attrs['data-switch'], b.label, /btn-success/.test(b.attrs.class), /btn-danger/.test(b.attrs.class)]),
        [['internet', 'On', true, false], ['messaging', 'Off', false, true], ['gaming', 'On', true, false]]);
    assert.deepEqual(toggles.map((b) => [b.attrs.role, b.attrs['aria-label'], b.attrs['aria-checked']]),
        [['switch', 'Internet', 'true'], ['switch', 'Messaging', 'false'], ['switch', 'Gaming', 'true']], 'for a screen reader');
    assert.match(dialogs[0].options.message, /class="pc-note text-danger" role="status"/);
    assert.deepEqual([...inDialog().matchAll(/<strong>([^<]*)<\/strong><br\/>\s*<small class="text-muted">([^<]*)</g)].map((m) => [m[1], m[2]]),
        [['Internet', 'within allowed hours'], ['Messaging', 'messaging always blocked'], ['Gaming', 'gaming allowed']]);
    w.onWidgetClose();
});

test('a press changes the open pop-up and the row behind it, and keeps the focus on the switch', async () => {
    const { w, toggles } = await showing({});
    answer = async (url) => (url.includes('setOverride') ? { result: 'saved' } : { ...status(false, 'none'),
        devices: [device({ gaming_blocked: true, gaming_override: 'block', gaming_reason: 'gaming override: block' })] });
    const real = globalThis.$;
    globalThis.$ = (q) => (q === '.pc-dialog-body :focus' ? { attr: () => 'gaming' } : real(q));
    try { await press(toggles[2]); } finally { globalThis.$ = real; }
    assert.deepEqual(buttonsIn(inDialog()).map((b) => b.label), ['On', 'On', 'Back to normal', 'Off']);
    assert.match(page['.pc-body'].html, /gaming off/);
    assert.ok(dialogs[0].open);
    assert.deepEqual(focused, ['.pc-dialog-body .pc-toggle[data-switch="gaming"]']);
    w.onWidgetClose();
});

test('the pop-up closes with its button, with the widget, and when its device is gone', async () => {
    let { w } = await showing({});
    dialogs[0].options.buttons[0].action(dialogs[0]);
    assert.equal(dialogs[0].open, false);
    assert.deepEqual(focused, ['.pc-open[data-uuid="dev-1"]'], 'the focus goes back to where it was opened from');
    await w.refresh();
    assert.equal(page['.pc-dialog-body'], undefined, 'a closed pop-up is not drawn again');
    open();
    assert.equal(dialogs.length, 2, 'and opens again');
    w.onWidgetClose();
    assert.equal(dialogs[1].open, false);
    ({ w } = await showing({}, {}));
    answer = async () => ({ ...status(false, 'none'), devices: [device({ uuid: 'dev-2' })] });
    await w.refresh();
    assert.equal(dialogs[0].open, false);
    w.onWidgetClose();
});

test('a change refused or not confirmed is said in the pop-up too, and gone with the next one', async () => {
    const { w, toggles } = await showing({});
    const good = answer;
    answer = async (url) => (url.includes('setOverride') ? { result: 'failed', message: 'unknown device' } : good(url));
    await press(toggles[0]);
    assert.match(page['.pc-note'].text, /refused: unknown device/);
    answer = async () => { throw { textStatus: 'error' }; };
    await press(toggles[0]);
    assert.equal(page['.pc-note'].text, 'The change was not confirmed, and the status cannot be read');
    answer = good;
    await w.refresh();
    assert.equal(page['.pc-note'].text, '', 'nor does it outlast the next status read');
    answer = async () => { throw { textStatus: 'error' }; };
    await w.refresh();
    assert.equal(page['.pc-note'].text, 'Unable to read status', 'the switches are of an older one');
    answer = good;
    await w.refresh();
    answer = async () => ({ status: 'failed' });
    await w.refresh();
    assert.equal(page['.pc-note'].text, 'Unable to read status', 'nor has an answer without devices any');
    answer = good;
    await press(toggles[0]);
    assert.equal(page['.pc-note'].text, '');
    w.onWidgetClose();
});

test('the full-width rows span the three columns', async () => {
    const w = fresh();
    let markup; const real = globalThis.$;
    globalThis.$ = (s) => { markup = s; return real(s); };
    try { w.getMarkup(); } finally { globalThis.$ = real; }
    const heads = [...markup.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
    assert.deepEqual(heads, ['Device', 'State', 'Switches']);
    // a narrow widget leaves out the State column, so that the names stay readable
    assert.match(markup, /@container \(max-width: \d+px\) \{ \.pc-wrap \.pc-state \{ display: none; \} \}/);
    assert.match(markup, /<th class="pc-state"[^>]*>State</);
    const spans = [];
    for (const reply of [async () => ({}), async () => { throw new Error('x'); }, async () => ({ ...status(false, 'none'), devices: [] })]) {
        answer = reply;
        await w.refresh();
        spans.push(page['.pc-body'].html.match(/colspan="(\d+)"/)[1]);
    }
    assert.deepEqual(spans, ['3', '3', '3']);
});

test('pressing a switch overrides that switch alone', async () => {
    const { w, toggles } = await showing({ messaging: 'schedule', gaming: 'schedule',
        gaming_blocked: true, gaming_setting_blocks: true });
    assert.deepEqual(await press(toggles[0]), sent('internet', 'block'));
    assert.deepEqual(await press(toggles[1]), sent('messaging', 'block'));
    assert.deepEqual(await press(toggles[2]), sent('gaming', 'allow'));
    w.onWidgetClose();
});

// with the hours too: an override left by an off and on during the day would cancel bedtime
test('over any setting, pressing overrides it and pressing again clears the override', async () => {
    for (const [setting, blocked] of [['on', true], ['off', false], ['schedule', true], ['schedule', false]]) {
        for (const name of ['messaging', 'gaming']) {
            const at = name === 'messaging' ? 1 : 2;
            const now = { [name]: setting, [`${name}_setting_blocks`]: blocked };
            let s = await showing({ ...now, [`${name}_blocked`]: blocked });
            assert.deepEqual(await press(s.toggles[at]), sent(name, blocked ? 'allow' : 'block'), `${name} ${setting}`);
            s.w.onWidgetClose();
            s = await showing({ ...now, [`${name}_blocked`]: !blocked, [`${name}_override`]: blocked ? 'allow' : 'block' });
            assert.deepEqual(await press(s.toggles[at]), sent(name, 'none'), `${name} ${setting}, back`);
            s.w.onWidgetClose();
        }
    }
});

test('the internet switch does the same: an off and on inside the hours leaves nothing to cancel bedtime', async () => {
    for (const blocked of [false, true]) {              // what Mode and the hours give now
        let s = await showing({ blocked, setting_blocks: blocked });
        assert.deepEqual(await press(s.toggles[0]), sent('internet', blocked ? 'allow' : 'block'));
        s.w.onWidgetClose();
        s = await showing({ blocked: !blocked, setting_blocks: blocked, override: blocked ? 'allow' : 'block' });
        assert.deepEqual(await press(s.toggles[0]), sent('internet', 'none'), 'back');
        s.w.onWidgetClose();
    }
    // switched off during the day, and now outside the hours: On means allow
    const { w, toggles } = await showing({ blocked: true, setting_blocks: true, override: 'block' });
    assert.deepEqual(await press(toggles[0]), sent('internet', 'allow'));
    w.onWidgetClose();
});

// the pop-up can be a minute old, or older in a phone's tab that was asleep
test('a press does what it says, also when the hours began or ended since the status was read', async () => {
    const posts = () => calls.filter((c) => c.method === 'POST').map((c) => JSON.parse(c.data).override);
    for (const [was, hours, want] of [
        [{ blocked: false, setting_blocks: true, override: 'allow' }, false, ['none', 'block']],    // Off, as the hours begin
        [{ blocked: true, setting_blocks: false, override: 'block' }, true, ['none', 'allow']],     // On, as they end
        [{ blocked: true, setting_blocks: true }, false, ['allow', 'none']],    // On, as they begin: nothing to cancel bedtime
        [{ blocked: false, setting_blocks: false }, true, ['block', 'none']],
        [{ blocked: false, setting_blocks: false }, false, ['block']],          // nothing changed: once
    ]) {
        const { w, toggles } = await showing(was);
        let override = was.override || 'none';
        answer = async (url, data) => {
            if (url.includes('setOverride')) { override = JSON.parse(data).override; return { result: 'saved' }; }
            return { ...status(false, 'none'), devices: [device({ override, setting_blocks: hours,
                blocked: override === 'none' ? hours : override === 'block' })] };
        };
        await press(toggles[0]);
        assert.deepEqual(posts(), want, JSON.stringify(was));
        assert.equal(buttonsIn(inDialog())[0].label === 'Back to normal', override !== 'none');
        assert.match(page['.pc-body'].html, was.blocked ? /Internet on/ : /Internet off/);
        w.onWidgetClose();
    }
    // a change that was refused, or whose outcome is not known, is not followed by another
    const { w, toggles } = await showing({ blocked: false, setting_blocks: true, override: 'allow' });
    for (const post of [() => ({ result: 'failed' }), () => { throw { textStatus: 'timeout' }; }]) {
        answer = async (url) => (url.includes('setOverride') ? post() : { ...status(false, 'none'), devices: [device({ override: 'allow' })] });
        await press(toggles[0]);
        assert.equal(posts().length, 1);
    }
    w.onWidgetClose();
});

test('an override the hours have caught up with is turned round, not cleared', async () => {
    // switched off during the day, and now outside the hours: On means allow, not the hours
    let s = await showing({ messaging: 'schedule', messaging_setting_blocks: true, messaging_override: 'block', messaging_blocked: true });
    assert.deepEqual(await press(s.toggles[1]), sent('messaging', 'allow'));
    s.w.onWidgetClose();
    s = await showing({ gaming: 'schedule', gaming_setting_blocks: false, gaming_override: 'allow', gaming_blocked: false });
    assert.deepEqual(await press(s.toggles[2]), sent('gaming', 'block'));
    s.w.onWidgetClose();
});

test('a button back to normal stands beside each overridden switch and clears that override alone', async () => {
    const none = await showing({});
    assert.equal(none.clocks.length, 0);
    assert.doesNotMatch(inDialog(), /Stays this way/);
    none.w.onWidgetClose();
    const { w, clocks } = await showing({ override: 'allow', messaging_override: 'block', gaming_override: 'allow' });
    assert.deepEqual(clocks.map((b) => [b.attrs['data-switch'], b.label]),
        [['internet', 'Back to normal'], ['messaging', 'Back to normal'], ['gaming', 'Back to normal']]);
    assert.equal(inDialog().match(/Stays this way every day until you change it\./g).length, 3, 'and how long it lasts');
    assert.deepEqual(await press(clocks[0]), sent('internet', 'none'));
    assert.deepEqual(await press(clocks[1]), sent('messaging', 'none'));
    assert.deepEqual(await press(clocks[2]), sent('gaming', 'none'));
    w.onWidgetClose();
});

test('the messaging and gaming switches say why, and that they change nothing while the internet is off', async () => {
    const set = { messaging_blocked: true, messaging: 'on', messaging_reason: 'messaging "always" blocked' };
    let s = await showing(set);
    assert.match(inDialog(), />messaging &quot;always&quot; blocked</);
    assert.equal(s.toggles[1].attrs.title, 'Allow messaging');
    assert.equal(s.toggles[2].attrs.title, 'Block gaming');
    assert.doesNotMatch(s.toggles[1].attrs.style || '', /opacity/);
    assert.doesNotMatch(inDialog() + page['.pc-body'].html, /no effect|opacity:0\.[56]/);
    s.w.onWidgetClose();
    s = await showing({ ...set, blocked: true });
    assert.equal(inDialog().match(/no effect while the internet is off<\/small>/g).length, 2);
    assert.equal(page['.pc-body'].html.match(/opacity/g).length, 2, 'their icons in the row too');
    assert.equal(s.toggles[0].attrs.title, 'Allow internet');
    assert.doesNotMatch(s.toggles[0].attrs.style || '', /opacity/);
    for (const b of s.toggles.slice(1)) assert.match(b.attrs.style, /opacity/);
    s.w.onWidgetClose();
});

test('a messaging or gaming block the firewall cannot enforce is named under the table, while it is in use', async () => {
    const error = 'alias NoMessaging is missing';
    let s = await showing({}, { messaging: { in_use: true, error }, gaming: { in_use: true, error: null } });
    assert.equal(page['.pc-msg small'].text, `0 addresses blocked via NoInternet. Messaging is not being blocked: ${error}`);
    s.w.onWidgetClose();
    s = await showing({}, { messaging: { in_use: false, error }, gaming: { in_use: true, error: 'gaming rule missing' } });
    assert.equal(page['.pc-msg small'].text, '0 addresses blocked via NoInternet. Gaming is not being blocked: gaming rule missing');
    assert.doesNotMatch(inDialog(), /not being blocked/, 'this device is not to be blocked');
    s.w.onWidgetClose();
    s = await showing({ messaging_blocked: true, gaming_blocked: true },
        { messaging: { in_use: true, error: null }, gaming: { in_use: true, error: 'a <rule> missing' } });
    assert.deepEqual(inDialog().match(/<small class="text-danger">[^<]*</g), ['<small class="text-danger">not being blocked: a &lt;rule&gt; missing<']);
    s.w.onWidgetClose();
});

test('after a press, a block not made yet is said to be on its way until the sync has had time', async () => {
    const used = new Set();                     // a block is in use from the press on
    const missing = (name) => ({ in_use: used.has(name), error: 'objects missing' });
    const { w, toggles } = await showing({});
    const reply = (post) => { answer = async (url, data) => {
        if (url.includes('setOverride')) { used.add(JSON.parse(data).switch); return post; }
        return { ...status(false, 'none'), devices: [device({ messaging_blocked: true })],
            messaging: missing('messaging'), gaming: missing('gaming') };
    }; };
    const line = (...troubles) => ['0 addresses blocked via NoInternet', ...troubles].join('. ');
    const [mBroken, gBroken] = ['Messaging', 'Gaming'].map((n) => `${n} is not being blocked: objects missing`);
    const [mSoon, gSoon] = ['Messaging', 'Gaming'].map((n) => `${n}: the change is being applied`);
    reply({ result: 'saved' });
    await press(toggles[1]);
    assert.equal(page['.pc-msg small'].text, line(mSoon));
    assert.match(inDialog(), /<small class="text-muted">the change is being applied</);
    assert.doesNotMatch(inDialog(), /not being blocked/);
    await press(toggles[2]);
    assert.equal(page['.pc-msg small'].text, line(mSoon, gSoon), 'a second press does not end the wait of the first');
    await pause(30);
    assert.equal(page['.pc-msg small'].text, line(mBroken, gBroken), 'one that lasts is named');
    reply({ result: 'saved' });
    await press(toggles[2]);
    assert.equal(page['.pc-msg small'].text, line(mBroken, gBroken), 'one that was there before the press is no effect of it');
    reply({ result: 'failed' });
    await press(toggles[1]);
    await w.refresh();
    assert.equal(page['.pc-msg small'].text, line(mBroken, gBroken), 'a refused change is not on its way');
    w.onWidgetClose();
});

// --- a device with several addresses --------------------------------------------
const shownFor = async (set) => {
    const w = fresh();
    answer = async () => {
        const s = status(false, 'none');
        Object.assign(s.devices[0], set);
        return s;
    };
    await w.refresh();
    const [, title, line] = page['.pc-body'].html.match(/<td [^>]*title="([^"]*)">\s*<strong>.*?<small class="([^"]*">[^<]*)</s);
    return { title, line };
};

test('several addresses without a MAC are all shown', async () => {
    assert.deepEqual(await shownFor({ address: '192.0.2.10, 192.0.2.11', is_mac: false,
                                      resolved: '192.0.2.10, 192.0.2.11', unresolved: [] }),
        { title: '192.0.2.10, 192.0.2.11', line: 'text-muted">192.0.2.10, 192.0.2.11' });
});

test('with a MAC among them, the addresses matched now are shown and the whole list is the tooltip', async () => {
    const address = '192.0.2.10, 00:00:5e:00:53:02';
    assert.deepEqual(await shownFor({ address, is_mac: true, resolved: '192.0.2.10, 198.51.100.20', unresolved: [] }),
        { title: address, line: 'text-muted">192.0.2.10, 198.51.100.20' });
    assert.deepEqual(await shownFor({ address, is_mac: true, resolved: '192.0.2.10', unresolved: ['00:00:5e:00:53:02'] }),
        { title: address, line: 'text-muted">192.0.2.10' });
});

test('a device whose MACs are all unseen is shown as unresolved', async () => {
    const address = '00:00:5e:00:53:01, 00:00:5e:00:53:02';
    assert.deepEqual(await shownFor({ address, is_mac: true, resolved: '', unresolved: address.split(', ') }),
        { title: address, line: 'text-danger">unresolved' });
});

test('the count under the table is of addresses: one blocked device can have two', async () => {
    const w = fresh();
    answer = async () => ({ ...status(true, 'none'), in_alias: 2 });
    await w.refresh();
    assert.equal(page['.pc-msg small'].text, '2 addresses blocked via NoInternet');
});
