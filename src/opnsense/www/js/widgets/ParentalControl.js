/*
 * ParentalControl.js - OPNsense dashboard widget
 *
 * One row per configured device, with a button that shows whether its internet,
 * messaging and gaming are on, and opens a pop-up with a switch for each.
 *
 * Each switch writes an *override* of its own, it does not edit the device's
 * settings. Flicking one off blocks the device until you flick it back or press
 * "Back to normal", which clears the override and returns the device to its configured
 * hours or setting. Flicking it back to what those give at that moment clears the
 * override too. Keeping "right now" and "normally" as separate concepts is
 * what stops a quick toggle silently destroying someone's schedule.
 *
 * Device state is never computed here. It comes from the same sync script the
 * cron run and the settings page use, so the widget cannot disagree with what
 * the settings decide. Right after a change the block count under the table can
 * lag until the background sync has applied it; the widget reads the status
 * again then.
 */

const CLIP = 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
const SWITCHES = {
    internet: { label: 'Internet', icon: 'fa-globe' },
    messaging: { label: 'Messaging', icon: 'fa-comment' },
    gaming: { label: 'Gaming', icon: 'fa-gamepad' },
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
        this.dialog = null;         // the open pop-up, and whose switches it shows
        this.shownUuid = null;
        this.applying = new Set();  // the switches pressed since the last follow-up read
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
                    <th style="${CLIP}text-align:right;width:90px;">Switches</th>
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
        $(document).on('click.parentalcontrol', '.pc-toggle', async function () {
            await self._press($(this).data('uuid'), $(this).attr('data-switch'), $(this).attr('data-want'));
        });
        $(document).on('click.parentalcontrol', '.pc-auto', async function () {
            await self._setOverride($(this).data('uuid'), 'none', $(this).attr('data-switch'));
        });

        await this.refresh();
    }

    // What to save for one of a device's switches to be as asked ('allow' or 'block').
    // Where the device's hours or setting give just that by themselves now, its
    // override is cleared instead: one left behind by an off and on during the day
    // would go on winning when the allowed hours end, or the setting is changed.
    _valueFor(uuid, name, want) {
        const d = this.rows.find((row) => row.uuid === uuid);
        return d && this._state(d, name).settingBlocks === (want === 'block') ? 'none' : want;
    }

    // The hours can have begun or ended since the status the switch shows was read, up
    // to a minute ago, or longer in a tab that was asleep. The status read after the
    // change tells, and then the other value is the one that does what was asked.
    async _press(uuid, name, want) {
        const value = this._valueFor(uuid, name, want);
        if (!await this._setOverride(uuid, value, name)) return;
        const now = this._valueFor(uuid, name, want);
        if (now !== value) await this._setOverride(uuid, now, name);
    }

    // True when the change was saved and the status read after it. That is read
    // whatever the change request did: a request that gets no
    // answer in time may still have been applied, and the switch must show what the
    // firewall has, not what it had. The override is applied by a sync running in
    // the background, so the status is read once more when that has had time, for
    // the block count under the table to catch up.
    async _setOverride(uuid, value, name = 'internet') {
        this._busy(true);
        if (!this._trouble(this.status, name)) this.applying.add(name);     // else it was there before
        let note = '';
        try {
            const res = await this.ajaxCall(`/api/parentalcontrol/settings/setOverride/${uuid}`,
                                            JSON.stringify({ switch: name, override: value }), 'POST');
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
        return shown && !note;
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

    // The values of one of a device's switches. Messaging and gaming change nothing
    // while the device's internet is off.
    _state(d, name) {
        const key = name === 'internet' ? '' : `${name}_`;
        return { blocked: d[`${key}blocked`], override: d[`${key}override`], reason: d[`${key}reason`],
                 settingBlocks: d[`${key}setting_blocks`], idle: name !== 'internet' && d.blocked };
    }

    // Why messaging or gaming is not being blocked though a device is to be, or ''. The
    // first use of a switch makes its aliases and rules in the background, so right
    // after a press they are still to come.
    _trouble(data, name) {
        const block = data[name];
        if (!block || !block.in_use || !block.error) return '';
        return this.applying.has(name) ? 'the change is being applied' : `not being blocked: ${block.error}`;
    }

    // The row's button: three states at a glance, and the way to the switches. What is
    // off is struck through as well as red.
    _opener(d) {
        const states = Object.keys(SWITCHES).map((name) => [name, this._state(d, name)]);
        const title = `${states.map(([name, s]) => `${name} ${s.blocked ? 'off' : 'on'}`).join(', ')} - change`;
        const text = this._esc(title.charAt(0).toUpperCase() + title.slice(1));
        return `<button type="button" class="btn btn-xs btn-default pc-open" data-uuid="${this._esc(d.uuid)}"
                 title="${text}" aria-label="${text}">
                 ${states.map(([name, s]) => `<span style="position:relative;display:inline-block;${s.idle ? 'opacity:0.6;' : ''}"
                     ><i class="fa ${SWITCHES[name].icon} fa-fw ${s.blocked ? 'text-danger' : 'text-success'}"></i>${
                     s.blocked ? '<i class="fa fa-slash fa-fw" style="position:absolute;left:0;top:0;line-height:inherit;"></i>' : ''
                     }</span>`).join(' ')}</button>`;
    }

    // One switch in the pop-up, with a button that clears its override while it has one.
    _switch(d, name) {
        const { blocked, override, reason, idle } = this._state(d, name);
        // The switch shows the CURRENT state, so clicking it asks for the opposite.
        const want = blocked ? 'allow' : 'block';
        const at = `data-uuid="${this._esc(d.uuid)}" data-switch="${name}"`;
        const trouble = blocked ? this._trouble(this.status, name) : '';
        const back = !override || override === 'none' ? '' : `<small>Stays this way every day until you change it.</small><br/>
                 <button type="button" class="btn btn-xs btn-default pc-auto" ${at}
                 style="margin-top:4px;" title="Clear override, follow the ${name === 'internet' ? 'schedule' : `${name} setting`}">
                 <i class="fa fa-clock-o fa-fw"></i> Back to normal</button>`;
        // the switch stands alone at the right at any width, so a thumb meets no other button
        return `<div style="display:flex;align-items:center;padding:10px 0;border-bottom:1px solid rgba(127,127,127,0.2);">
            <i class="fa ${SWITCHES[name].icon} fa-fw fa-lg"></i>
            <div style="flex:1;min-width:0;padding:0 12px;text-align:left;word-break:normal;overflow-wrap:anywhere;">
                <strong>${SWITCHES[name].label}</strong><br/>
                <small class="text-muted">${this._esc(reason)}${idle ? ' - no effect while the internet is off' : ''}</small>
                ${trouble ? `<br/><small class="${this.applying.has(name) ? 'text-muted' : 'text-danger'}">${this._esc(trouble)}</small>` : ''}
                ${back ? `<br/>${back}` : ''}</div>
            <button type="button" role="switch" aria-label="${SWITCHES[name].label}" aria-checked="${!blocked}"
                 class="btn btn-sm pc-toggle ${blocked ? 'btn-danger' : 'btn-success'}" ${at} data-want="${want}"
                 title="${blocked ? 'Allow' : 'Block'} ${name}" style="min-width:64px;${idle ? 'opacity:0.5;' : ''}">
                 <i class="fa fa-power-off fa-fw"></i> ${blocked ? 'Off' : 'On'}</button></div>`;
    }

    _switches(d) { return Object.keys(SWITCHES).map((name) => this._switch(d, name)).join(''); }

    _openDialog(uuid) {
        const d = this.rows.find((row) => row.uuid === uuid);
        if (!d || this.dialog) return;
        this.shownUuid = uuid;
        this.dialog = BootstrapDialog.show({
            title: this._esc(d.name),       // which the pop-up takes as HTML
            message: `<div class="pc-dialog" style="position:relative;">${COVER}<div class="pc-dialog-body">${
                this._switches(d)}</div><small class="pc-note text-danger" role="status"></small></div>`,
            nl2br: false,
            animate: false,
            draggable: true,
            onhidden: () => {
                this.dialog = null;
                $(`.pc-open[data-uuid="${this._esc(uuid)}"]`).focus();      // where it was opened from
            },
            buttons: [{ label: 'Close', action: (dialog) => dialog.close() }],
        });
    }

    // The open pop-up, from the status just read.
    _renderDialog() {
        if (!this.dialog) return;
        const d = this.rows.find((row) => row.uuid === this.shownUuid);
        if (!d) { this.dialog.close(); return; }
        const held = $('.pc-dialog-body :focus').attr('data-switch');   // drawing again would lose it
        $('.pc-dialog-body').html(this._switches(d));
        $('.pc-note').text('');
        if (held) $(`.pc-dialog-body .pc-toggle[data-switch="${held}"]`).focus();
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
