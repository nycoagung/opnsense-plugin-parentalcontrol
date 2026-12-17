// The dashboard widget and its choices (ParentalControl.js). Run:  node --test tests/WidgetTest.mjs
//
// After a choice is pressed the widget must show what the firewall now has, even when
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
let focused;                // the selectors the widget gave the focus to, a choice's with how
let handlers;               // 'click.parentalcontrol .pc-choice' => the widget's handler
const node = (selector) => {
    const r = page[selector] || (page[selector] = { css: {} });
    const api = {
        0: selector.startsWith('.pc-choice') ? { focus: (how) => focused.push([selector, how]) } : undefined,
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
        const d = { options, open: true, footer: '', getModalFooter: () => ({ prepend(html) { d.footer = html; } }), close() { if (d.open) { d.open = false; options.onhidden(d); } } };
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

test('a choice is posted once, then the state the firewall reports is shown', async () => {
    const w = fresh();
    answer = async (url) => (url.includes('setBlock') ? { result: 'saved', override: 'allow' } : status(false, 'allow'));
    await w._choose('dev-1', 'internet', 'allow');
    assert.deepEqual(calls.map((c) => [c.method, c.url]), [
        ['POST', '/api/parentalcontrol/settings/setBlock/dev-1'],
        ['GET', '/api/parentalcontrol/service/status']]);
    assert.deepEqual(JSON.parse(calls[0].data), { switch: 'internet', setting: 'allow' });
    assert.match(page['.pc-body'].html, /title="Internet allowed,/);
    assert.match(page['.pc-body'].html, /override: allow/);
    assert.equal(page['.pc-msg small'].text, '0 addresses blocked via NoInternet');
    w.onWidgetClose();
});

test('when the change gets no answer in time, the widget still shows what the firewall has, and says so', async () => {
    const w = fresh();
    answer = async (url) => {
        if (url.includes('setBlock')) throw { textStatus: 'timeout' };
        return status(false, 'allow');      // the firewall applied it all the same
    };
    await w._choose('dev-1', 'internet', 'allow');
    assert.deepEqual(calls.map((c) => c.method), ['POST', 'GET'], 'the status is read after the failed change');
    assert.match(page['.pc-body'].html, /title="Internet allowed,/, 'the row shows the state the firewall reports');
    assert.match(page['.pc-msg small'].text, /not confirmed/i, 'the note says the change was not confirmed');
    assert.match(page['.pc-msg small'].text, /what the firewall has now/i);
    w.onWidgetClose();
});

test('a change the firewall refuses is reported with its reason, and the status still read', async () => {
    const w = fresh();
    answer = async (url) => (url.includes('setBlock')
        ? { result: 'failed', message: 'unknown device' } : status(true, 'none'));
    await w._choose('dev-1', 'internet', 'allow');
    assert.deepEqual(methods(), ['POST', 'GET']);
    assert.match(page['.pc-msg small'].text, /refused: unknown device/i);
    w.onWidgetClose();
});

test('when the status cannot be read either, the note does not claim to show the firewall', async () => {
    const w = fresh();
    answer = async () => { throw { textStatus: 'error' }; };
    await w._choose('dev-1', 'internet', 'allow');
    assert.match(page['.pc-body'].html, /Unable to read status/);
    assert.match(page['.pc-msg small'].text, /not confirmed/i);
    assert.doesNotMatch(page['.pc-msg small'].text, /firewall has now/i);
    w.onWidgetClose();
});

test('the status is read again once the background sync has had time, so the block count catches up', async () => {
    const w = fresh();
    let synced = false;         // pf's table changes only when the background sync has run
    answer = async (url) => {
        if (url.includes('setBlock')) return { result: 'saved', override: 'block' };
        const s = status(true, 'block');
        s.in_alias = synced ? 1 : 0;
        return s;
    };
    await w._choose('dev-1', 'internet', 'block');
    assert.equal(page['.pc-msg small'].text, '0 addresses blocked via NoInternet');
    synced = true;
    await pause(30);
    assert.deepEqual(methods(), ['POST', 'GET', 'GET'], 'one more status read after the change');
    assert.equal(page['.pc-msg small'].text, '1 address blocked via NoInternet');
    w.onWidgetClose();
});

test('closing the widget cancels the follow-up status read', async () => {
    const w = fresh();
    answer = async (url) => (url.includes('setBlock') ? { result: 'saved', override: 'allow' } : status(false, 'allow'));
    await w._choose('dev-1', 'internet', 'allow');
    w.onWidgetClose();
    await pause(30);
    assert.deepEqual(methods(), ['POST', 'GET']);
});

test('the loading cover is taken down when the change and the refresh are done', async () => {
    const w = fresh();
    answer = async (url) => { if (url.includes('setBlock')) throw { textStatus: 'error' }; return status(true, 'none'); };
    await w._choose('dev-1', 'internet', 'block');
    assert.equal(w._n, 0);
    assert.equal(page['.pc-loading'].css.display, 'none');
    w.onWidgetClose();
});

// --- the pop-up and its choices ---------------------------------------------------
const device = (set) => ({ uuid: 'dev-1', name: 'Tablet-Example', address: '192.0.2.10', is_mac: false,
    resolved: '192.0.2.10', mode: 'schedule', blocked: false, override: 'none', reason: 'within allowed hours',
    weekdays: 'mon,tue,wed,thu,fri,sat,sun', allow_from: '07:00', allow_to: '21:00',
    messaging: 'off', messaging_override: 'none', messaging_blocked: false, messaging_reason: 'messaging allowed',
    gaming: 'off', gaming_override: 'none', gaming_blocked: false, gaming_reason: 'gaming allowed', ...set });
const buttonsIn = (html) => [...html.matchAll(/<button\s([^>]*)>(.*?)<\/button>/gs)].map(([, attrs, inner]) => ({
    attrs: Object.fromEntries([...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map(([, k, v]) => [k, v])),
    inner, label: inner.replace(/<[^>]*>/g, '').trim() }));
const open = () => handlers['click.parentalcontrol .pc-open'].call(buttonsIn(page['.pc-body'].html)[0]);
// the widget showing one device with its pop-up open, and the pop-up's buttons in page order
const showing = async (set, rest = {}) => {
    const w = fresh();
    answer = async (url) => (url.includes('setBlock') ? { result: 'saved' }
        : { ...status(false, 'none'), devices: [device(set)], ...rest });
    await w.onMarkupRendered();
    open();
    return { w, choices: buttonsIn(inDialog()) };
};
const press = async (b) => {
    calls = [];
    await handlers['click.parentalcontrol .pc-choice'].call(b);
    return { url: calls[0].url, ...JSON.parse(calls[0].data) };
};
const sent = (name, setting) => ({ url: '/api/parentalcontrol/settings/setBlock/dev-1', switch: name, setting });
// what is chosen in the open pop-up: [internet, messaging, gaming]
const chosen = () => buttonsIn(inDialog()).filter((b) => b.attrs['aria-pressed'] === 'true').map((b) => b.label);
const [NOT, ALWAYS, HOURS] = ['Not blocked', 'Blocked', 'Blocked outside allowed hours'];

test('a row has one button, which shows the three states and opens the choices', async () => {
    const { w } = await showing({ name: 'Tablet "A" <b>', messaging: 'on', messaging_blocked: true });
    const rows = buttonsIn(page['.pc-body'].html);
    assert.equal(rows.length, 1);
    assert.match(rows[0].attrs.class, /pc-open/);
    assert.equal(rows[0].attrs.title, 'Internet allowed, messaging blocked, gaming allowed - change');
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

test('the pop-up has three choices for the internet, messaging and gaming each, and says how each is now', async () => {
    const { w, choices } = await showing({ messaging: 'on', messaging_blocked: true, messaging_reason: 'messaging always blocked' });
    assert.deepEqual(choices.map((b) => [b.attrs['data-switch'], b.attrs['data-setting'], b.label]), [
        ['internet', 'allow', NOT], ['internet', 'block', ALWAYS], ['internet', 'schedule', HOURS],
        ['messaging', 'off', NOT], ['messaging', 'on', ALWAYS], ['messaging', 'schedule', HOURS],
        ['gaming', 'off', NOT], ['gaming', 'on', ALWAYS], ['gaming', 'schedule', HOURS]]);
    assert.deepEqual([...inDialog().matchAll(/<strong>([^<]*)<\/strong>.*?<small class="text-muted">([^<]*)</gs)].map((m) => [m[1], m[2]]),
        [['Internet', 'Allowed now - within allowed hours'], ['Messaging', 'Blocked now - messaging always blocked'],
         ['Gaming', 'Allowed now - gaming allowed']]);
    assert.deepEqual([...inDialog().matchAll(/role="group" aria-label="([^"]*)"/g)].map((m) => m[1]), ['Internet', 'Messaging', 'Gaming']);
    // the body scrolls, on a phone always: there a note about a failed change would be out of sight
    assert.match(dialogs[0].footer, /class="pc-note text-danger" role="status"/);
    assert.doesNotMatch(dialogs[0].options.message, /pc-note/);
    w.onWidgetClose();
});

test('the choice that applies is marked: by its colour, a tick, and for a screen reader', async () => {
    const looks = { [NOT]: 'btn-success', [ALWAYS]: 'btn-danger', [HOURS]: 'btn-info' };
    for (const [set, want] of [
        [{}, [HOURS, NOT, NOT]],
        [{ mode: 'allow', messaging: 'on', gaming: 'schedule' }, [NOT, ALWAYS, HOURS]],
        [{ mode: 'block', messaging: 'schedule', gaming: 'on' }, [ALWAYS, HOURS, ALWAYS]],
        // an override, from the device's dialog or an earlier release, is what applies
        [{ mode: 'schedule', override: 'allow', messaging: 'on', messaging_override: 'allow', gaming: 'off', gaming_override: 'block' },
            [NOT, NOT, ALWAYS]],
        [{ mode: 'allow', override: 'block', messaging: 'schedule', messaging_override: 'block', gaming: 'schedule', gaming_override: 'allow' },
            [ALWAYS, ALWAYS, NOT]],
        // damaged settings: what sync.php makes of them
        [{ mode: '', messaging: 'x', gaming: '' }, [HOURS, ALWAYS, ALWAYS]],
    ]) {
        const { w, choices } = await showing(set);
        assert.deepEqual(chosen(), want, JSON.stringify(set));
        for (const b of choices) {
            const on = b.attrs['aria-pressed'] === 'true';
            assert.match(b.attrs.class, new RegExp(on ? `${looks[b.label]}\\b` : 'btn-default\\b'));
            assert.equal(/fa-check/.test(b.inner), on);
            assert.equal(/color:#101218/.test(b.attrs.style), on, 'dark text: white on these colours is hard to read');
        }
        w.onWidgetClose();
    }
});

test('pressing a choice saves that one, whatever is chosen now', async () => {
    for (const set of [{}, { mode: 'block', blocked: true, override: 'allow', messaging_override: 'block', gaming: 'on' }]) {
        const { w, choices } = await showing(set);
        for (const b of choices) assert.deepEqual(await press(b), sent(b.attrs['data-switch'], b.attrs['data-setting']));
        w.onWidgetClose();
    }
});

test('a press changes the open pop-up and the row behind it, and keeps the focus on the choice', async () => {
    const { w, choices } = await showing({});
    answer = async (url) => (url.includes('setBlock') ? { result: 'saved' } : { ...status(false, 'none'),
        devices: [device({ gaming: 'on', gaming_blocked: true, gaming_reason: 'gaming always blocked' })] });
    const real = globalThis.$;
    globalThis.$ = (q) => (q === '.pc-dialog-body :focus' ? { attr: (k) => ({ 'data-switch': 'gaming', 'data-setting': 'on' })[k] } : real(q));
    try { await press(choices[7]); } finally { globalThis.$ = real; }
    assert.deepEqual(chosen(), [HOURS, NOT, ALWAYS]);
    assert.match(page['.pc-body'].html, /gaming blocked/);
    assert.ok(dialogs[0].open);
    assert.deepEqual(focused, [['.pc-choice[data-switch="gaming"][data-setting="on"]', { preventScroll: true }]],
        'without scrolling back to it: the parent may have moved on to another one');
    w.onWidgetClose();
});

test('the pop-up says first which hours the third choice goes by, and that a choice stays', async () => {
    for (const [set, want] of [
        [{}, '07:00 to 21:00, every day'],
        [{ weekdays: 'mon,fri', allow_from: '21:00', allow_to: '07:00' }, '21:00 to 07:00, Mon, Fri'],
        [{ weekdays: '' }, '07:00 to 21:00, on no day'],
        [{ weekdays: 'mon', allow_from: '00:00', allow_to: '00:00' }, 'all day'],
        [{ weekdays: 'mon,<b>' }, '07:00 to 21:00, Mon, &lt;b&gt;'],
        // damaged ones: the firewall blocks then
        [{ allow_from: '', allow_to: '' }, 'none, the times are not valid'],
        [{ allow_to: '24:00' }, 'none, the times are not valid'],
    ]) {
        const { w } = await showing(set);
        const said = `Allowed hours: ${want}. A choice stays until you change it.<`;
        assert.ok(inDialog().includes(said), want);
        assert.ok(inDialog().indexOf(said) < inDialog().indexOf('pc-choice'), 'before the choices, where a phone shows it');
        w.onWidgetClose();
    }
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
    const { w, choices } = await showing({});
    const good = answer;
    answer = async (url) => (url.includes('setBlock') ? { result: 'failed', message: 'unknown device' } : good(url));
    await press(choices[0]);
    assert.match(page['.pc-note'].text, /refused: unknown device/);
    answer = async () => { throw { textStatus: 'error' }; };
    await press(choices[0]);
    assert.equal(page['.pc-note'].text, 'The change was not confirmed, and the status cannot be read');
    answer = good;
    await w.refresh();
    assert.equal(page['.pc-note'].text, '', 'nor does it outlast the next status read');
    answer = async () => { throw { textStatus: 'error' }; };
    await w.refresh();
    assert.equal(page['.pc-note'].text, 'Unable to read status', 'the choices are of an older one');
    answer = good;
    await w.refresh();
    answer = async () => ({ status: 'failed' });
    await w.refresh();
    assert.equal(page['.pc-note'].text, 'Unable to read status', 'nor has an answer without devices any');
    answer = good;
    await press(choices[0]);
    assert.equal(page['.pc-note'].text, '');
    w.onWidgetClose();
});

test('the full-width rows span the three columns', async () => {
    const w = fresh();
    let markup; const real = globalThis.$;
    globalThis.$ = (s) => { markup = s; return real(s); };
    try { w.getMarkup(); } finally { globalThis.$ = real; }
    const heads = [...markup.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
    assert.deepEqual(heads, ['Device', 'State', 'Blocking']);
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

test('a device that is to be blocked but is not in the block list is not called blocked', async () => {
    const two = { mode: 'block', blocked: true, reason: 'always blocked', resolved: '192.0.2.10, 198.51.100.4' };
    for (const [entries, missing] of [[['192.0.2.10', '198.51.100.4'], false], [['192.0.2.10'], true], [[], true]]) {
        const { w } = await showing(two, { alias_entries: entries });
        assert.equal(inDialog().includes('>Should be blocked - always blocked<'), missing);
        assert.equal(inDialog().includes('<small class="text-danger">not in the block list yet<'), missing);
        assert.equal(inDialog().includes('>Blocked now - always blocked<'), !missing);
        w.onWidgetClose();
    }
    // nothing to find in the list: an allowed device, and one whose MAC is not seen now
    for (const set of [{}, { ...two, resolved: '', is_mac: true }]) {
        const { w } = await showing(set, { alias_entries: [] });
        assert.doesNotMatch(inDialog(), /Should be|block list/);
        w.onWidgetClose();
    }
    // just pressed: the sync that fills the list is on its way, but not for ever
    const { w, choices } = await showing({}, { alias_entries: [] });
    w.followUpMs = 30;
    answer = async (url) => (url.includes('setBlock') ? { result: 'saved' } : { ...status(true, 'none'), alias_entries: [], devices: [device(two)] });
    await press(choices[1]);
    assert.match(inDialog(), />Should be blocked - always blocked<.*<small class="text-muted">the change is being applied</s);
    await pause(60);
    assert.match(inDialog(), /<small class="text-danger">not in the block list yet</);
    w.onWidgetClose();
});

test('messaging and gaming say why, or that they change nothing while the internet is blocked', async () => {
    const set = { messaging_blocked: true, messaging: 'on', messaging_reason: 'messaging "always" blocked' };
    let s = await showing(set);
    assert.match(inDialog(), />Blocked now - messaging &quot;always&quot; blocked</);
    assert.doesNotMatch(inDialog() + page['.pc-body'].html, /No effect|opacity:0\.[56]/);
    s.w.onWidgetClose();
    s = await showing({ ...set, blocked: true });
    assert.equal(inDialog().match(/>No effect now - the internet is blocked<\/small>/g).length, 2);
    assert.equal(inDialog().match(/ now - /g).length, 3, 'and not that they are allowed or blocked');
    assert.equal(page['.pc-body'].html.match(/opacity/g).length, 2, 'their icons in the row too');
    assert.deepEqual([...inDialog().matchAll(/aria-label="([^"]*)" style="([^"]*)"/g)].map((m) => [m[1], /opacity/.test(m[2])]),
        [['Internet', false], ['Messaging', true], ['Gaming', true]]);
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
    const { w, choices } = await showing({});
    const reply = (post) => { answer = async (url, data) => {
        if (url.includes('setBlock')) { used.add(JSON.parse(data).switch); return post; }
        return { ...status(false, 'none'), devices: [device({ messaging_blocked: true })],
            messaging: missing('messaging'), gaming: missing('gaming') };
    }; };
    const line = (...troubles) => ['0 addresses blocked via NoInternet', ...troubles].join('. ');
    const [mBroken, gBroken] = ['Messaging', 'Gaming'].map((n) => `${n} is not being blocked: objects missing`);
    const [mSoon, gSoon] = ['Messaging', 'Gaming'].map((n) => `${n}: the change is being applied`);
    reply({ result: 'saved' });
    await press(choices[4]);
    assert.equal(page['.pc-msg small'].text, line(mSoon));
    assert.match(inDialog(), /<small class="text-muted">the change is being applied</);
    assert.match(inDialog(), />Should be blocked - /);
    assert.doesNotMatch(inDialog(), /not being blocked/);
    await press(choices[7]);
    assert.equal(page['.pc-msg small'].text, line(mSoon, gSoon), 'a second press does not end the wait of the first');
    await pause(30);
    assert.equal(page['.pc-msg small'].text, line(mBroken, gBroken), 'one that lasts is named');
    reply({ result: 'saved' });
    await press(choices[7]);
    assert.equal(page['.pc-msg small'].text, line(mBroken, gBroken), 'one that was there before the press is no effect of it');
    reply({ result: 'failed' });
    await press(choices[4]);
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
