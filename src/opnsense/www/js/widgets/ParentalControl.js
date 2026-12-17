/*
 * ParentalControl.js - OPNsense dashboard widget
 *
 * One row per configured device, with a button that shows whether its internet,
 * messaging and gaming are blocked, and opens a pop-up with three choices for each:
 * not blocked, blocked, or blocked outside the device's allowed hours.
 *
 * A choice is the device's own setting, the same as in its dialog, so it stays until
 * another is chosen. The hours are never changed here: the third choice goes back to
 * them. Choosing also clears an override, which would win over the setting.
 *
 * Device state is never computed here. It comes from the same sync script the
 * cron run and the settings page use, so the widget cannot disagree with what
 * the settings decide. Right after a change the block count under the table can
 * lag until the background sync has applied it; the widget reads the status
 * again then.
 */

const CLIP = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
// What each of a device's blocks can be set to: these, saved as its values in this order.
// The chosen one's text is dark, as in core's dark theme: white on these is hard to read.
const CHOICES = [
    { label: 'Not blocked', look: 'btn-success' },
    { label: 'Blocked', look: 'btn-danger' },
    { label: 'Blocked outside allowed hours', look: 'btn-info' },
];
// `other` is the choice that sync.php takes any other, damaged value for.
const SWITCHES = {
    internet: { label: 'Internet', icon: 'fa-globe', field: 'mode', values: ['allow', 'block', 'schedule'], other: 2 },
    messaging: { label: 'Messaging', icon: 'fa-comment', field: 'messaging', values: ['off', 'on', 'schedule'], other: 1 },
    gaming: { label: 'Gaming', icon: 'fa-gamepad', field: 'gaming', values: ['off', 'on', 'schedule'], other: 1 },
};
// Covers what a request is about to change: the table, and the pop-up.
const COVER = `<div class="pc-loading" style="display:none;position:absolute;top:0;left:0;right:0;bottom:0;
                 background:rgba(127,127,127,0.12);z-index:20;align-items:center;justify-content:center;">
                <i class="fa fa-spinner fa-spin fa-2x" style="opacity:0.7;"></i>
            </div>`;
// a narrow widget keeps the room for the names; the pop-up says the state too
const NARROW = '.pc-wrap { container-type: inline-size; } '
    + '@container (max-width: 259px) { .pc-wrap .pc-state { display: none; } }';

export default class ParentalControl extends BaseWidget {

    constructor(config) {
        super(config);
        this.tickTimeout = 60;
        this.followUpMs = 20000;    // a sync looking up the messaging and gaming servers takes 7-17 s
        this.rows = [];
        this.status = {};
        this.dialog = null;         // the open pop-up, and whose choices it shows
        this.shownUuid = null;
        this.applying = new Set();  // what was changed since the last follow-up read
    }

    getGridOptions() { return { sizeToContent: 650 }; }

    getMarkup() {
        return $(`
        <div class="pc-wrap" style="position:relative;">
            <style>${NARROW}</style>
            ${COVER}
            <table class="table table-condensed table-hover" style="margin-bottom:4px;table-layout:fixed;width:100%;">
                <thead><tr>
                    <th style="${CLIP}text-align:left;">Device</th>
                    <th class="pc-state" style="${CLIP}text-align:left;width:33%;">State</th>
                    <th style="${CLIP}text-align:right;width:90px;">Blocking</th>
                </tr></thead>
                <tbody class="pc-body"></tbody>
            </table>
            <div class="pc-msg"><small class="text-muted"></small></div>
        </div>`);
    }

    // Values land inside title="..." and data-uuid="...", and .text().html()
    // leaves quotes intact - today only the model's masks stop that mattering.
    _esc(s) {
        return $('<div>').text(s === null || s === undefined ? '' : String(s)).html()
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    _busy(on) {
        this._n = Math.max(0, (this._n || 0) + (on ? 1 : -1));
        if (this._n > 0) {
            if (!this._t) { this._t = setTimeout(() => { this._t = null; $('.pc-loading').css('display', 'flex'); }, 150); }
        } else {
            clearTimeout(this._t); this._t = null; $('.pc-loading').css('display', 'none');
        }
    }

    _fitHeight() {
        try {
            const item = $('.pc-wrap').closest('.grid-stack-item')[0];
            if (!item) return;
            const gridEl = item.closest('.grid-stack');
            const grid = gridEl && gridEl.gridstack;
            if (grid && typeof grid.resizeToContent === 'function') grid.resizeToContent(item);
        } catch (e) { /* not on a gridstack dashboard */ }
    }

    async onMarkupRendered() {
        const self = this;
        $(document).off('.parentalcontrol');

        $(document).on('click.parentalcontrol', '.pc-open', function () { self._openDialog($(this).attr('data-uuid')); });
        $(document).on('click.parentalcontrol', '.pc-choice', async function () {
            await self._choose($(this).data('uuid'), $(this).attr('data-switch'), $(this).attr('data-setting'));
        });

        await this.refresh();
    }

    // The status is read whatever the change request did: a request that gets no
    // answer in time may still have been applied, and the pop-up must show what the
    // firewall has, not what it had. The change is applied by a sync running in
    // the background, so the status is read once more when that has had time, for
    // the block count under the table to catch up.
    async _choose(uuid, name, setting) {
        this._busy(true);
        const before = this.rows.find((row) => row.uuid === uuid);
        if (!this._trouble(this.status, name, before)) this.applying.add(name);     // else it was there before
        let note = '';
        try {
            const res = await this.ajaxCall(`/api/parentalcontrol/settings/setBlock/${uuid}`,
                                            JSON.stringify({ switch: name, setting }), 'POST');
            if (!res || res.result !== 'saved') {
                note = 'The change was refused' + (res && res.message ? `: ${res.message}` : '');
            }
        } catch (e) {
            note = 'The change was not confirmed';
        }
        let shown = false;
        try {
            shown = await this.refresh();
        } finally { this._busy(false); }
        if (note) {
            $('.pc-msg small').text(shown ? `${note} - the list shows what the firewall has now` : note);
        }
        $('.pc-note').text(shown ? note : `${note || 'The change was saved'}, and the status cannot be read`);
        clearTimeout(this._followUp);
        this._followUp = setTimeout(() => {
            this._followUp = null;
            this.applying.clear();
            this.refresh();
        }, this.followUpMs);
    }

    async onWidgetTick() { await this.refresh(); }

    // true when the devices were shown from a status read just now
    async refresh() {
        this._busy(true);
        try {
            const data = await this.ajaxCall('/api/parentalcontrol/service/status');
            if (!data || !Array.isArray(data.devices)) {
                $('.pc-body').html('<tr><td colspan="3" class="text-muted">' +
                    '<a href="/ui/parentalcontrol">Not configured yet</a></td></tr>');
                $('.pc-note').text('Unable to read status');
                return false;
            }
            this.rows = data.devices;
            this._render(data);
            return true;
        } catch (e) {
            $('.pc-body').html('<tr><td colspan="3" class="text-danger">Unable to read status</td></tr>');
            $('.pc-note').text('Unable to read status');
            return false;
        } finally { this._busy(false); }
    }

    // One of a device's blocks: whether it blocks now and why, and which choice applies.
    // An override, from the device's dialog or an earlier release, is the same as one of
    // the first two. Messaging and gaming change nothing while the internet is blocked.
    _state(d, name) {
        const key = name === 'internet' ? '' : `${name}_`;
        const { field, values, other } = SWITCHES[name];
        const set = values.indexOf(d[field]);
        return { blocked: d[`${key}blocked`], reason: d[`${key}reason`], idle: name !== 'internet' && d.blocked,
                 chosen: { allow: 0, block: 1 }[d[`${key}override`]] ?? (set < 0 ? other : set) };
    }

    // Why what is to be blocked is not, or ''. The internet: this device has an address
    // the block list lacks. Messaging and gaming: nothing can enforce them, on any device.
    // A sync in the background fills the list, and makes their aliases and rules at the
    // first use, so right after a change that is still to come.
    _trouble(data, name, d) {
        const block = data[name];
        let why = '';
        if (name === 'internet') {
            // `resolved` is in the form pf lists addresses in
            const lacks = (address) => !data.alias_entries.includes(address);
            if (d && d.blocked && d.resolved && data.alias_entries && d.resolved.split(', ').some(lacks)) {
                why = 'not in the block list yet';
            }
        } else if (block && block.in_use && block.error) {
            why = `not being blocked: ${block.error}`;
        }
        return why && this.applying.has(name) ? 'the change is being applied' : why;
    }

    // The row's button: three states at a glance, and the way to the choices. What is
    // blocked is struck through as well as red.
    _opener(d) {
        const states = Object.keys(SWITCHES).map((name) => [name, this._state(d, name)]);
        const title = `${states.map(([name, s]) => `${name} ${s.blocked ? 'blocked' : 'allowed'}`).join(', ')} - change`;
        const text = this._esc(title.charAt(0).toUpperCase() + title.slice(1));
        return `<button type="button" class="btn btn-xs btn-default pc-open" data-uuid="${this._esc(d.uuid)}"
                 title="${text}" aria-label="${text}">
                 ${states.map(([name, s]) => `<span style="position:relative;display:inline-block;${s.idle ? 'opacity:0.6;' : ''}"
                     ><i class="fa ${SWITCHES[name].icon} fa-fw ${s.blocked ? 'text-danger' : 'text-success'}"></i>${
                     s.blocked ? '<i class="fa fa-slash fa-fw" style="position:absolute;left:0;top:0;line-height:inherit;"></i>' : ''
                     }</span>`).join(' ')}</button>`;
    }

    // One block in the pop-up: how it is now and why, and its three choices, side by side
    // where they fit.
    _block(d, name) {
        const { blocked, reason, idle, chosen } = this._state(d, name);
        const { label, icon, values } = SWITCHES[name];
        const trouble = blocked ? this._trouble(this.status, name, d) : '';
        const now = idle ? 'No effect now - the internet is blocked'
            : `${!blocked ? 'Allowed now' : trouble ? 'Should be blocked' : 'Blocked now'} - ${this._esc(reason)}`;
        return `<div style="padding:10px 0;border-bottom:1px solid rgba(127,127,127,0.2);text-align:left;word-break:normal;overflow-wrap:anywhere;">
            <i class="fa ${icon} fa-fw fa-lg"></i> <strong>${label}</strong><br/>
            <small class="text-muted">${now}</small>
            ${trouble ? `<br/><small class="${this.applying.has(name) ? 'text-muted' : 'text-danger'}">${this._esc(trouble)}</small>` : ''}
            <div role="group" aria-label="${label}" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;${idle ? 'opacity:0.6;' : ''}">
                ${CHOICES.map((c, i) => `<button type="button" class="btn btn-sm pc-choice ${i === chosen ? c.look : 'btn-default'}"
                    aria-pressed="${i === chosen}" data-uuid="${this._esc(d.uuid)}" data-switch="${name}" data-setting="${values[i]}"
                    style="margin:0;white-space:normal;${i === chosen ? 'color:#101218;' : ''}">${i === chosen ? '<i class="fa fa-check fa-fw"></i> ' : ''}${c.label}</button>`).join('')}
            </div></div>`;
    }

    // The hours the third choice goes by; equal times mean all day, on any day, and times
    // that are not valid that it always blocks.
    _hours(d) {
        if (![d.allow_from, d.allow_to].every((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t))) return 'none, the times are not valid';
        const days = String(d.weekdays || '').split(',').filter(Boolean).map((day) => day.charAt(0).toUpperCase() + day.slice(1));
        return d.allow_from === d.allow_to ? 'all day'
            : `${d.allow_from} to ${d.allow_to}, ${days.length === 7 ? 'every day' : days.join(', ') || 'on no day'}`;
    }

    _blocks(d) {
        return `<p style="margin:0;"><small>Allowed hours: ${this._esc(this._hours(d))}. A choice stays until you change it.</small></p>`
            + Object.keys(SWITCHES).map((name) => this._block(d, name)).join('');
    }

    _openDialog(uuid) {
        const d = this.rows.find((row) => row.uuid === uuid);
        if (!d || this.dialog) return;
        this.shownUuid = uuid;
        this.dialog = BootstrapDialog.show({
            title: this._esc(d.name),       // which the pop-up takes as HTML
            message: `<div class="pc-dialog" style="position:relative;">${COVER}<div class="pc-dialog-body">${
                this._blocks(d)}</div></div>`,
            nl2br: false,
            animate: false,
            draggable: true,
            onhidden: () => {
                this.dialog = null;
                $(`.pc-open[data-uuid="${this._esc(uuid)}"]`).focus();      // where it was opened from
            },
            buttons: [{ label: 'Close', action: (dialog) => dialog.close() }],
        });
        // beside the button, as the rest scrolls: on a phone it would be out of sight there
        this.dialog.getModalFooter().prepend(
            '<small class="pc-note text-danger" role="status" style="display:block;text-align:left;"></small>');
    }

    // The open pop-up, from the status just read.
    _renderDialog() {
        if (!this.dialog) return;
        const d = this.rows.find((row) => row.uuid === this.shownUuid);
        if (!d) { this.dialog.close(); return; }
        const focus = $('.pc-dialog-body :focus');       // drawing again would lose it
        const [held, setting] = [focus.attr('data-switch'), focus.attr('data-setting')];
        $('.pc-dialog-body').html(this._blocks(d));
        $('.pc-note').text('');
        // without scrolling back to it: the parent may have moved on to another choice
        if (held) $(`.pc-choice[data-switch="${held}"][data-setting="${setting}"]`)[0]?.focus({ preventScroll: true });
    }

    _render(data) {
        this.status = data;
        if (this.rows.length === 0) {
            $('.pc-body').html('<tr><td colspan="3" class="text-muted">' +
                '<a href="/ui/parentalcontrol">No devices configured</a></td></tr>');
        } else {
            $('.pc-body').html(this.rows.map((d) => {
                // for a MAC, the configured value is an identity and the resolved
                // address is what is actually enforced - show the latter
                const shown = d.is_mac
                    ? (d.resolved || 'unresolved')
                    : d.address;
                const cls = (d.is_mac && !d.resolved) ? 'text-danger' : 'text-muted';
                return `<tr>
                    <td style="text-align:left;${CLIP}" title="${this._esc(d.address)}">
                        <strong>${this._esc(d.name)}</strong><br/>
                        <small class="${cls}">${this._esc(shown)}</small></td>
                    <td class="pc-state" style="text-align:left;${CLIP}" title="${this._esc(d.reason)}">
                        <small>${this._esc(d.reason)}</small></td>
                    <td style="text-align:right;">${this._opener(d)}</td></tr>`;
            }).join(''));
        }
        // the buttons show what was decided; say so when nothing can enforce it
        const trouble = ['messaging', 'gaming'].map((name) => [name, this._trouble(data, name)]).filter(([, why]) => why)
            .map(([name, why]) => `. ${SWITCHES[name].label}${this.applying.has(name) ? ':' : ' is'} ${why}`);
        $('.pc-msg small').text(data.enabled
            ? `${data.in_alias} ${data.in_alias === 1 ? 'address' : 'addresses'} blocked via ${data.alias}${trouble.join('')}`
            : 'Parental control is disabled - no device is being blocked');
        this._renderDialog();
        this._fitHeight();
    }

    onWidgetClose() {
        $(document).off('.parentalcontrol');
        clearTimeout(this._followUp);
        this._followUp = null;
        if (this.dialog) this.dialog.close();
    }
}
