// The settings page's script for a device's addresses (index.volt): the suggestions
// under the Address field, and the addresses on the Status tab. Run:
//   node --test tests/PageTest.mjs
//
// The two parts are taken out of the page and run on a small stand-in for jQuery. What
// a browser offers from a <datalist> is its own rule, so the rules are stood in too.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const volt = readFileSync(new URL('../src/opnsense/mvc/app/views/OPNsense/ParentalControl/index.volt', import.meta.url), 'utf8')
    .replace(/\{\{\s*lang\._\((['"])(.*?)\1\)\s*\}\}/g, '$2');
const between = (from, to) => {
    const a = volt.indexOf(from), b = volt.indexOf(to, a);
    assert.ok(a >= 0 && b > a, `the page still has "${from.trim()}"`);
    return volt.slice(a, b);
};
const addressPart = between('var completeAddressList = ', '/* the Settings tab as last loaded');
const statusPart = between('var loadStatus = ', 'loadStatus();\n');

// --- the page, reduced to what the two parts touch ------------------------------
const page = () => {
    const nodes = {};
    const make = () => ({ attrs: {}, children: [], handlers: {}, value: '' });
    const wrap = (els) => {
        const api = {
            length: els.length,
            attr(k, v) {
                if (v === undefined) return els[0]?.attrs[k];
                els.forEach((e) => { e.attrs[k] = v; }); return api;
            },
            val(v) { if (v === undefined) return els[0]?.value; els.forEach((e) => { e.value = v; }); return api; },
            each(f) { els.forEach((e) => f.call(e)); return api; },
            append(c) { els[0].children.push(c.el); return api; },
            appendTo() { nodes['#pc-address-list'] = els[0]; return api; },
            on(type, f) { els.forEach((e) => { e.handlers[type.split('.')[0]] = f; }); return api; },
            off() { return api; },
            trigger(type) { els.forEach((e) => e.handlers[type]?.call(e)); return api; },
            text(v) { els[0].text = String(v); return api; },
            html(v) {
                if (v === undefined) {
                    return els[0].text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                }
                els[0].html = v; return api;
            },
            bootgrid() { return api; },
            el: els[0],
        };
        return api;
    };
    const $ = (s) => {
        if (typeof s !== 'string') return wrap([s]);
        if (s.startsWith('<')) return wrap([make()]);
        const option = s.match(/^#pc-address-list option(?:\[value="(.*)"\])?$/);
        if (option) {
            return wrap((nodes['#pc-address-list']?.children || [])
                .filter((o) => option[1] === undefined || o.attrs.value === option[1]));
        }
        if (s === '#pc-address-list' && !nodes[s]) return wrap([]);
        return wrap([nodes[s] ||= make()]);
    };
    return $;
};

const HOSTS = { rows: [{ ip: '192.0.2.10', host: 'Phone-Example', hwaddr: '00:00:5e:00:53:01' },
                       { ip: '192.0.2.11', host: 'Tablet-Example' }] };
const LEASES = { rows: [{ address: '198.51.100.20', hwaddr: '00:00:5e:00:53:02', hostname: 'Guest-Example' }] };

const dialog = () => {
    const $ = page();
    const ajaxCall = (url, data, done) => done(url.includes('searchHost') ? HOSTS : LEASES);
    new Function('$', 'ajaxCall', addressPart)($, ajaxCall);
    const field = $('#device\\.address'), name = $('#device\\.name');
    const options = () => $('#pc-address-list').el.children.map((o) => ({ ...o.attrs }));
    return {
        name, field, options,
        open(value = '') { field.val(value); $('#DialogDevice').trigger('shown'); },
        type(value) { field.val(value).trigger('input'); },
        // the browser puts the option's value in the field
        pick(option) { field.val(option.value).trigger('input').trigger('change'); },
    };
};
// What each browser offers for the text in the field. Firefox looks for all of it in
// the label alone; Safari in the value or the label.
const firefox = (text, options) => options.filter((o) => o.label.toUpperCase().includes(text.toUpperCase()));
const safari = (text, options) => options.filter((o) => `${o.value}\n${o.label}`.toUpperCase().includes(text.toUpperCase()));
const browsers = { firefox, safari };

test('a new device is offered every known address, a reservation by IP and a lease by MAC', () => {
    const d = dialog();
    d.open();
    assert.deepEqual(d.options().map((o) => o.value), ['192.0.2.10', '192.0.2.11', '00:00:5e:00:53:02']);
    assert.match(d.options()[0].label, /^Phone-Example .*reserved/);
});

for (const [browser, offered] of Object.entries(browsers)) {
    test(`after a comma, ${browser} still offers every address, and finds one by name`, () => {
        for (const comma of [',', ', ']) {
            const d = dialog();
            d.open();
            d.type(`192.0.2.10${comma}`);
            assert.equal(offered(d.field.val(), d.options()).length, 3, 'all of them after the comma');
            d.type(`192.0.2.10${comma}tab`);
            assert.deepEqual(offered(d.field.val(), d.options()).map((o) => o.value), [`192.0.2.10${comma}192.0.2.11`]);
        }
    });
}

test('picking one after a comma adds to the list, and a third to both', () => {
    const d = dialog();
    d.open();
    d.type('192.0.2.10, ');
    d.pick(d.options()[2]);
    assert.equal(d.field.val(), '192.0.2.10, 00:00:5e:00:53:02');
    d.type('192.0.2.10, 00:00:5e:00:53:02, ');
    d.pick(d.options()[1]);
    assert.equal(d.field.val(), '192.0.2.10, 00:00:5e:00:53:02, 192.0.2.11');
});

test('a dialog opened on a saved list adds to it, and one opened after it starts afresh', () => {
    const d = dialog();
    d.open('192.0.2.10, 192.0.2.11');
    assert.equal(d.options()[2].value, '192.0.2.10, 00:00:5e:00:53:02');
    d.open('');
    assert.equal(d.options()[2].value, '00:00:5e:00:53:02');
    assert.match(d.options()[2].label, /^Guest-Example/);
});

test('an empty name is filled from the pick alone, a given one kept', () => {
    const d = dialog();
    d.open();
    d.type('192.0.2.10, ');
    d.pick(d.options()[1]);
    assert.equal(d.name.val(), 'Tablet-Example');
    d.pick(d.options()[0]);
    assert.equal(d.name.val(), 'Tablet-Example');
});

// --- the Status tab ---------------------------------------------------------------
const addressCell = (device) => {
    const $ = page();
    const data = { enabled: true, alias: 'NoInternet', in_alias: 0, cron: 'enabled',
                   devices: [{ name: 'Phone-Example', reason: '', ...device }] };
    new Function('$', 'ajaxGet', 'counted', 'gameStatus', `${statusPart}loadStatus();`)(
        $, (url, args, done) => done(data), (n) => String(n), null);
    return $('#status-body').el.html.split('<td>')[2].replace(/<\/td>$/, '');
};

test('Status shows what is matched now, and the MACs that are not seen', () => {
    const address = '192.0.2.10, 00:00:5e:00:53:02, 00:00:5e:00:53:03';
    assert.equal(addressCell({ address, is_mac: true, resolved: '192.0.2.10, 198.51.100.20', unresolved: ['00:00:5e:00:53:03'] }),
        `${address}<br/><small class="text-muted">&rarr; 192.0.2.10, 198.51.100.20</small>` +
        '<br/><small class="text-muted">not seen now: 00:00:5e:00:53:03</small>');
});

test('Status says when none of a device\'s addresses can be matched, and adds nothing for plain addresses', () => {
    const mac = '00:00:5e:00:53:02';
    assert.equal(addressCell({ address: mac, is_mac: true, resolved: '', unresolved: [mac] }),
        `${mac}<br/><small class="text-danger">not resolvable right now</small>`);
    assert.equal(addressCell({ address: '192.0.2.10, 192.0.2.11', is_mac: false, resolved: '192.0.2.10, 192.0.2.11', unresolved: [] }),
        '192.0.2.10, 192.0.2.11');
});
