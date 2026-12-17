{#
 # Parental Control - settings page
 #}

<script>
    $(document).ready(function () {
        $("#grid-devices").UIBootgrid({
            search: '/api/parentalcontrol/settings/searchDevice',
            get: '/api/parentalcontrol/settings/getDevice/',
            set: '/api/parentalcontrol/settings/setDevice/',
            add: '/api/parentalcontrol/settings/addDevice/',
            del: '/api/parentalcontrol/settings/delDevice/',
            toggle: '/api/parentalcontrol/settings/toggleDevice/',
            options: {
                formatters: {
                    // Escape explicitly rather than trusting the grid: description
                    // is user-supplied, and a limited user holding this page's
                    // privilege could otherwise store markup that a full admin
                    // executes when viewing the list.
                    safe: function (column, row) {
                        return $('<div>').text(row[column.id] === undefined ? '' : row[column.id]).html();
                    },
                    commands: function (column, row) {
                        return '<button type="button" class="btn btn-xs btn-default command-edit bootgrid-tooltip" ' +
                               'data-row-id="' + row.uuid + '"><span class="fa fa-pencil fa-fw"></span></button> ' +
                               '<button type="button" class="btn btn-xs btn-default command-copy bootgrid-tooltip" ' +
                               'data-row-id="' + row.uuid + '"><span class="fa fa-clone fa-fw"></span></button> ' +
                               '<button type="button" class="btn btn-xs btn-default command-delete bootgrid-tooltip" ' +
                               'data-row-id="' + row.uuid + '"><span class="fa fa-trash-o fa-fw"></span></button>';
                    }
                }
            },
        });

        /* the gaming part of the last status, for what each game blocks; null until
           the status has loaded (loadStatus()) */
        var gameStatus = null;
        /* a count with its noun: '1 host', '8 hosts' */
        var counted = function (n, one, many) {
            return (n === 1 ? one : many).replace('%s', n);
        };
        /* the reasons sync.php gives for a game that blocks nothing */
        var whyText = {
            'switched off': "{{ lang._('switched off') }}",
            'no answer': "{{ lang._('no answer') }}",
            'not looked up in time': "{{ lang._('not looked up in time') }}",
            'answers through a CDN or shared front end': "{{ lang._('answers through a CDN or shared front end') }}",
            'every answer is guarded': "{{ lang._('every answer is guarded') }}"
        };
        $("#grid-games").UIBootgrid({
            search: '/api/parentalcontrol/settings/searchGame',
            get: '/api/parentalcontrol/settings/getGame/',
            set: '/api/parentalcontrol/settings/setGame/',
            add: '/api/parentalcontrol/settings/addGame/',
            del: '/api/parentalcontrol/settings/delGame/',
            toggle: '/api/parentalcontrol/settings/toggleGame/',
            options: {
                formatters: {
                    /* the name is the parent's own text: escaped, as the devices' are */
                    safe: function (column, row) {
                        return $('<div>').text(row[column.id] === undefined ? '' : row[column.id]).html();
                    },
                    /* no copy: it would repeat the game's name and hosts, which a save refuses */
                    commands: function (column, row) {
                        return '<button type="button" class="btn btn-xs btn-default command-edit bootgrid-tooltip" ' +
                               'data-row-id="' + row.uuid + '"><span class="fa fa-pencil fa-fw"></span></button> ' +
                               '<button type="button" class="btn btn-xs btn-default command-delete bootgrid-tooltip" ' +
                               'data-row-id="' + row.uuid + '"><span class="fa fa-trash-o fa-fw"></span></button>';
                    },
                    /* what the game is blocked by, from its own lists */
                    blockedBy: function (column, row) {
                        var count = function (list) {
                            return String(list || '').split(',').filter(function (item) {
                                return item.trim() !== '';
                            }).length;
                        };
                        var hosts = count(row.hosts), proxies = count(row.proxy_hosts), ranges = count(row.ranges);
                        var parts = [];
                        if (hosts) {
                            parts.push(counted(hosts, "{{ lang._('%s host') }}", "{{ lang._('%s hosts') }}"));
                        }
                        if (proxies) {
                            parts.push(counted(proxies, "{{ lang._('%s proxy host') }}", "{{ lang._('%s proxy hosts') }}"));
                        }
                        if (ranges) {
                            parts.push(counted(ranges, "{{ lang._('%s range') }}", "{{ lang._('%s ranges') }}"));
                        }
                        return $('<div>').text(parts.join(', ')).html();
                    },
                    /* what the last refresh blocked for the game, or why nothing */
                    blocking: function (column, row) {
                        if (gameStatus === null) {
                            return '';
                        }
                        var outcome = (gameStatus.games || {})[row.uuid];
                        var text;
                        if (!gameStatus.in_use) {
                            text = "{{ lang._('not in use') }}";
                        } else if (outcome === undefined) {
                            text = "{{ lang._('not refreshed yet') }}";
                        } else if (outcome.addresses || outcome.ranges) {
                            var parts = [];
                            if (outcome.addresses) {
                                parts.push(counted(outcome.addresses, "{{ lang._('%s address') }}",
                                    "{{ lang._('%s addresses') }}"));
                            }
                            if (outcome.ranges) {
                                parts.push(counted(outcome.ranges, "{{ lang._('%s range') }}", "{{ lang._('%s ranges') }}"));
                            }
                            text = parts.join(', ');
                        } else {
                            text = whyText[outcome.why] || outcome.why || '';
                        }
                        return $('<div>').text(text).html();
                    }
                }
            },
        });

        /*
         * Address suggestions from Dnsmasq. A native <datalist> is used rather
         * than a select widget so the field stays a plain text input: typing an
         * arbitrary address still works, and the model's own validation is
         * unchanged.
         *
         * Which value is suggested depends on how the device is known:
         *   - a static reservation suggests its IP, because the reservation
         *     already pins that MAC to that address permanently
         *   - a device seen only in a lease suggests its MAC, because its
         *     address is dynamic and would drift
         *
         * The field takes several addresses, separated by commas, and a browser
         * matches a suggestion against all of the text: Firefox its label alone,
         * the others its value or its label. So both carry what is already typed up
         * to the last comma, and picking one adds to the list instead of replacing it.
         */
        var completeAddressList = function () {
            var typed = (/^.*, */.exec($('#device\\.address').val() || '') || [''])[0];
            $('#pc-address-list option').each(function () {
                $(this).attr('value', typed + $(this).attr('data-address'))
                    .attr('label', typed + $(this).attr('data-label'));
            });
        };
        var choicesLoaded = false;
        function loadAddressChoices() {
            if (choicesLoaded) { return; }
            choicesLoaded = true;
            var seen = {};
            var $list = $('#pc-address-list');
            if ($list.length === 0) {
                $list = $('<datalist id="pc-address-list"></datalist>').appendTo('body');
            }
            var add = function (value, label) {
                if (!value || seen[value]) { return; }
                seen[value] = true;
                $list.append($('<option>').attr('data-address', value).attr('data-label', label));
            };
            /* dnsmasq writes '*' for a client that sent no hostname */
            var nameOf = function (v, fallback) {
                return (v && v !== '*') ? v : fallback;
            };
            ajaxCall('/api/dnsmasq/settings/searchHost', {rowCount: 1000}, function (hosts) {
                var byIp = {};
                ((hosts || {}).rows || []).forEach(function (h) {
                    if (!h.ip) { return; }
                    byIp[h.ip] = true;
                    add(h.ip, nameOf(h.host, h.ip) + '  ·  reserved' + (h.hwaddr ? '  ·  ' + h.hwaddr : ''));
                });
                completeAddressList();
                ajaxCall('/api/dnsmasq/leases/search', {rowCount: 1000}, function (leases) {
                    ((leases || {}).rows || []).forEach(function (l) {
                        if (!l.address || byIp[l.address]) { return; }
                        if (l.hwaddr) {
                            add(l.hwaddr, nameOf(l.hostname, l.address) + '  ·  ' + l.address + '  ·  dynamic, tracked by MAC');
                        } else {
                            add(l.address, nameOf(l.hostname, l.address) + '  ·  dynamic');
                        }
                    });
                    completeAddressList();
                });
            });
        }

        /* attach the list each time the dialog opens - the field is re-rendered */
        $('#DialogDevice').on('shown.bs.modal', function () {
            loadAddressChoices();
            var $addr = $('#device\\.address');
            $addr.attr('list', 'pc-address-list').attr('autocomplete', 'off');
            $addr.off('input.pclist').on('input.pclist', completeAddressList);
            completeAddressList();
            /* base_form has no native time type, so promote these to HTML5 time
               inputs after render. Their value format is HH:MM, which is exactly
               what the model already validates, so nothing else changes. */
            $('#device\\.allow_from, #device\\.allow_to').attr('type', 'time').attr('step', '60');
            $addr.off('change.pcfill').on('change.pcfill', function () {
                /* fill an empty name from the chosen entry, never overwrite one */
                var $name = $('#device\\.name');
                if ($name.val()) { return; }
                var opt = $('#pc-address-list option[value="' + $(this).val() + '"]').attr('data-label') || '';
                var label = opt.split('  ·  ')[0];
                if (label) { $name.val(label); }
            });
        });

        /* the Settings tab as last loaded or saved; null until it has loaded */
        var savedSettings = null;
        var data_get_map = {'frm_general': "/api/parentalcontrol/settings/get"};
        mapDataToFormUI(data_get_map).done(function () {
            formatTokenizersUI();
            $('.selectpicker').selectpicker('refresh');
            savedSettings = JSON.stringify(getFormData('frm_general'));
            /* the Apply bar's reminder, as the devices grid shows it after a save;
               core's token field reports its changes as change events too */
            $('#frm_general').on('change', function () {
                $(document).trigger('settings-changed');
            });
        });

        // Resolved state comes from the same script the cron run uses, so the
        // page can never disagree with what is actually enforced.
        var loadStatus = function () {
            ajaxGet("/api/parentalcontrol/service/status", {}, function (data) {
                if (data === undefined || data.devices === undefined) { return; }
                var esc = function (v) { return $('<div>').text(v).html(); };
                var badgeOf = function (blocked) {
                    return blocked
                        ? '<span class="label label-danger">{{ lang._("blocked") }}</span>'
                        : '<span class="label label-success">{{ lang._("allowed") }}</span>';
                };
                var rows = data.devices.map(function (d) {
                    // a MAC only means something once resolved, so show what it
                    // actually matched rather than just the configured value
                    var addr = $('<div>').text(d.address).html();
                    if (d.is_mac) {
                        addr += d.resolved
                            ? '<br/><small class="text-muted">&rarr; ' + $('<div>').text(d.resolved).html() + '</small>'
                            : '<br/><small class="text-danger">{{ lang._("not resolvable right now") }}</small>';
                        // of several addresses, the MACs not in use now
                        if (d.resolved && (d.unresolved || []).length) {
                            addr += '<br/><small class="text-muted">' +
                                "{{ lang._('not seen now: %s') }}".replace('%s', esc(d.unresolved.join(', '))) + '</small>';
                        }
                    }
                    return '<tr><td>' + $('<div>').text(d.name).html() + '</td>' +
                           '<td>' + addr + '</td>' +
                           '<td>' + $('<div>').text(d.reason).html() + '</td>' +
                           '<td>' + badgeOf(d.blocked) + '</td>' +
                           '<td>' + badgeOf(d.messaging_blocked) +
                           ' <small class="text-muted">' + esc(d.messaging_reason) + '</small></td>' +
                           '<td>' + badgeOf(d.gaming_blocked) +
                           ' <small class="text-muted">' + esc(d.gaming_reason) + '</small></td></tr>';
                }).join('');
                $("#status-body").html(rows);
                $("#status-alias").text(data.alias + ' (' + data.in_alias + ' ' + "{{ lang._('entries in pf') }}" + ')');
                var cron = {'enabled': '', 'disabled': "{{ lang._('schedule cron is disabled') }}",
                            'absent': "{{ lang._('schedule cron not installed') }}"}[data.cron] || '';
                // a disabled plugin disables its own job: no warning then
                var warn = cron && data.enabled ? [cron] : [];
                if (data.ipv6_active) {
                    warn.push("{{ lang._('IPv6 is active - blocked devices keep IPv6 internet access') }}");
                }
                $("#status-cron").html(warn.length
                    ? ' &middot; <span class="text-danger">' + warn.join(' &middot; ') + '</span>' : '');
                // one summary for messaging and one for gaming, built the same way;
                // refreshed_at is null both out of use and before the first
                // refresh, so in_use decides which wording applies; extra, already
                // escaped, comes before the problems
                var summary = function (c, entriesText, offText, extra) {
                    c = c || {};
                    var errs = c.errors || [];
                    var problems = errs.slice(0, 3).map(esc);
                    if (errs.length > 3) {
                        problems.push("{{ lang._('and %s more') }}".replace('%s', esc(errs.length - 3)));
                    }
                    if (c.error) {
                        problems.unshift('<span class="text-danger">' + esc(c.error) + '</span>');
                    }
                    return ' &middot; ' + (c.in_use
                        ? entriesText.replace('%s', esc(c.entries)) + ' &middot; ' +
                          (c.refreshed_at
                              ? "{{ lang._('refreshed %s') }}".replace('%s', esc(new Date(c.refreshed_at * 1000)
                                  .toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})))
                              : "{{ lang._('not refreshed yet') }}")
                        : offText) +
                        (extra ? ' &middot; ' + extra : '') +
                        (problems.length ? ' &middot; ' + problems.join(' &middot; ') : '');
                };
                $("#status-messaging").html(summary(data.messaging,
                    "{{ lang._('Messaging: %s server entries') }}", "{{ lang._('Messaging: not in use') }}"));
                var gamesOn = (data.gaming || {}).games_enabled || 0;
                $("#status-gaming").html(summary(data.gaming,
                    "{{ lang._('Gaming: %s game-server entries') }}", "{{ lang._('Gaming: not in use') }}",
                    esc(counted(gamesOn, "{{ lang._('%s game on') }}", "{{ lang._('%s games on') }}"))));
                /* the Games list shows what each game blocked at the last refresh */
                gameStatus = data.gaming || null;
                $("#grid-games").bootgrid('reload');
            });
        };
        loadStatus();
        $("#refreshStatus").click(function () { loadStatus(); });

        /* base_apply_button only emits the markup; without this the button has
           no label and does nothing. Apply also saves the Settings tab, which has
           no Save button: only when it changed, so an Apply after a device edit
           adds no configuration revision. An invalid setting stops the Apply, and
           core's validation handling brings up the tab (settings_tab). */
        $("#reconfigureAct").SimpleActionButton({
            onPreAction: function () {
                var dfObj = new $.Deferred();
                var settings = JSON.stringify(getFormData('frm_general'));
                if (savedSettings === null || settings === savedSettings) {
                    return dfObj.resolve();
                }
                saveFormToEndpoint("/api/parentalcontrol/settings/set", 'frm_general', function () {
                    savedSettings = settings;
                    dfObj.resolve();
                }, true, function () {
                    dfObj.reject();
                });
                return dfObj;
            },
            onAction: function () { loadStatus(); }
        });
    });
</script>

<ul class="nav nav-tabs" role="tablist" id="maintabs">
    <li class="active"><a data-toggle="tab" href="#devices">{{ lang._('Devices') }}</a></li>
    <li><a data-toggle="tab" href="#games">{{ lang._('Games') }}</a></li>
    <li><a data-toggle="tab" href="#status">{{ lang._('Status') }}</a></li>
    <li><a data-toggle="tab" id="settings_tab" href="#settings">{{ lang._('Settings') }}</a></li>
</ul>

<div class="tab-content content-box">
    <div id="devices" class="tab-pane fade in active">
        <table id="grid-devices" class="table table-condensed table-hover table-striped"
               data-editDialog="DialogDevice" data-editAlert="change_message_base_form">
            <thead>
                <tr>
                    <th data-column-id="uuid" data-type="string" data-identifier="true" data-visible="false">{{ lang._('ID') }}</th>
                    <th data-column-id="enabled" data-width="6em" data-type="string" data-formatter="rowtoggle">{{ lang._('Enabled') }}</th>
                    <th data-column-id="name" data-type="string" data-formatter="safe">{{ lang._('Name') }}</th>
                    <th data-column-id="address" data-type="string" data-formatter="safe">{{ lang._('Address') }}</th>
                    <th data-column-id="mode" data-type="string">{{ lang._('Mode') }}</th>
                    <th data-column-id="weekdays" data-type="string">{{ lang._('Days') }}</th>
                    <th data-column-id="allow_from" data-type="string" data-width="6em">{{ lang._('From') }}</th>
                    <th data-column-id="allow_to" data-type="string" data-width="6em">{{ lang._('Until') }}</th>
                    <th data-column-id="override" data-type="string">{{ lang._('Override') }}</th>
                    <th data-column-id="messaging" data-type="string">{{ lang._('Messaging') }}</th>
                    <th data-column-id="messaging_override" data-type="string" data-visible="false">{{ lang._('Messaging override') }}</th>
                    <th data-column-id="gaming" data-type="string">{{ lang._('Gaming') }}</th>
                    <th data-column-id="gaming_override" data-type="string" data-visible="false">{{ lang._('Gaming override') }}</th>
                    <th data-column-id="description" data-type="string" data-formatter="safe">{{ lang._('Description') }}</th>
                    <th data-column-id="commands" data-width="7em" data-formatter="commands" data-sortable="false">{{ lang._('Commands') }}</th>
                </tr>
            </thead>
            <tbody></tbody>
            <tfoot>
                <tr>
                    <td></td>
                    <td colspan="14"><button data-action="add" type="button" class="btn btn-xs btn-default"><span class="fa fa-plus fa-fw"></span></button></td>
                </tr>
            </tfoot>
        </table>
    </div>

    <div id="games" class="tab-pane fade in">
        <table id="grid-games" class="table table-condensed table-hover table-striped"
               data-editDialog="DialogGame" data-editAlert="change_message_base_form">
            <thead>
                <tr>
                    <th data-column-id="uuid" data-type="string" data-identifier="true" data-visible="false">{{ lang._('ID') }}</th>
                    <th data-column-id="enabled" data-width="6em" data-type="string" data-formatter="rowtoggle">{{ lang._('Enabled') }}</th>
                    <th data-column-id="name" data-type="string" data-formatter="safe">{{ lang._('Name') }}</th>
                    <th data-column-id="blockedBy" data-type="string" data-formatter="blockedBy" data-sortable="false">{{ lang._('Blocked by') }}</th>
                    <th data-column-id="blocking" data-type="string" data-formatter="blocking" data-sortable="false">{{ lang._('Blocking now') }}</th>
                    <th data-column-id="commands" data-width="7em" data-formatter="commands" data-sortable="false">{{ lang._('Commands') }}</th>
                </tr>
            </thead>
            <tbody></tbody>
            <tfoot>
                <tr>
                    <td></td>
                    <td colspan="5"><button data-action="add" type="button" class="btn btn-xs btn-default"><span class="fa fa-plus fa-fw"></span></button></td>
                </tr>
            </tfoot>
        </table>
    </div>

    <div id="status" class="tab-pane fade in">
        <div class="table-responsive">
            <table class="table table-condensed table-striped">
                <thead>
                    {# the summary row lives inside the table so it lines up with
                       the columns by construction, rather than by guessing padding #}
                    <tr>
                        <th colspan="5" style="border-bottom: none;">
                            {{ lang._('Alias') }}: <span id="status-alias">-</span>
                            <span id="status-cron" class="text-muted"></span>
                            <span id="status-messaging"></span>
                            <span id="status-gaming"></span>
                        </th>
                        <th style="border-bottom: none; text-align: right;">
                            <button id="refreshStatus" type="button" class="btn btn-xs btn-default">
                                <span class="fa fa-refresh fa-fw"></span> {{ lang._('Refresh') }}
                            </button>
                        </th>
                    </tr>
                    <tr>
                        <th>{{ lang._('Name') }}</th>
                        <th>{{ lang._('Address') }}</th>
                        <th>{{ lang._('Reason') }}</th>
                        <th>{{ lang._('State') }}</th>
                        <th>{{ lang._('Messaging') }}</th>
                        <th>{{ lang._('Gaming') }}</th>
                    </tr>
                </thead>
                <tbody id="status-body"></tbody>
            </table>
        </div>
    </div>

    <div id="settings" class="tab-pane fade in">
        {{ partial("layout_partials/base_form", ['fields': generalForm, 'id': 'frm_general']) }}
    </div>
</div>

{{ partial("layout_partials/base_apply_button", {'data_endpoint': '/api/parentalcontrol/service/reconfigure'}) }}

{{ partial("layout_partials/base_dialog",['fields': deviceForm, 'id':'DialogDevice', 'label':lang._('Edit device')]) }}

{{ partial("layout_partials/base_dialog",['fields': gameForm, 'id':'DialogGame', 'label':lang._('Edit game')]) }}
