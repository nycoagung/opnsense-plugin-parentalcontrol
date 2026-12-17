#!/usr/local/bin/php
<?php
/**
 * The addresses a device is entered with: one, or several separated by commas. How
 * they are read, which of them pf is given to match, what each block and the status
 * hold for a device that has several, and what the settings accept.
 *
 * Runs anywhere PHP does - no OPNsense, no firewall.
 *
 *   php tests/AddressTest.php
 */

$base = __DIR__ . '/../src/opnsense/';
require_once $base . 'scripts/OPNsense/ParentalControl/lib/messaging.php';
require_once $base . 'scripts/OPNsense/ParentalControl/lib/gaming.php';

/* the functions under test, loaded without running the enforcement script */
$src = (string)file_get_contents($base . 'scripts/OPNsense/ParentalControl/sync.php');
foreach (['isMac', 'deviceAddresses', 'deviceTargets', 'resolveDevices', 'resolveDevice', 'deviceSchedule',
    'scheduleDecision', 'timeToMinutes'] as $name) {
    if (!preg_match('/^function ' . $name . '\(.*?\n\}/sm', $src, $m)) {
        echo "could not extract $name\n";
        exit(1);
    }
    eval($m[0]);
}

/* a model field, and a device made of them, standing in for core's */
class BaseField
{
    public function __construct(private string $value = '')
    {
    }

    public function getValue(): string
    {
        return $this->value;
    }

    public function isEqual(string $value): bool
    {
        return $this->value === $value;
    }
}

#[AllowDynamicProperties]
class Device extends BaseField
{
    /** @param array<string, string> $set */
    public function __construct(array $set)
    {
        $defaults = ['enabled' => '1', 'name' => 'Phone', 'address' => '', 'mode' => 'allow', 'weekdays' => '',
            'allow_from' => '07:00', 'allow_to' => '21:00', 'override' => 'none', 'messaging' => 'off', 'gaming' => 'off',
            'messaging_override' => 'none', 'gaming_override' => 'none'];
        foreach ($set + $defaults as $name => $value) {
            $this->$name = new BaseField($value);
        }
    }
}

$pass = $fail = 0;
function check(string $name, mixed $got, mixed $want): void
{
    global $pass, $fail;
    if ($got === $want) {
        $pass++;
        echo "  pass  $name\n";
    } else {
        $fail++;
        echo "  FAIL  $name\n        got  " . json_encode($got) . "\n        want " . json_encode($want) . "\n";
    }
}

const HOME_MAC = '00:00:5e:00:53:01';
const GUEST_MAC = '00:00:5e:00:53:02';

/* ---- reading the field --------------------------------------------------- */

check('one address is a list of one', deviceAddresses('192.0.2.10'), ['192.0.2.10']);
check('one MAC is kept as typed', deviceAddresses('00:00:5E:00:53:01'), ['00:00:5E:00:53:01']);
check('several, with a space after the comma',
    deviceAddresses('192.0.2.10, ' . GUEST_MAC . ', 198.51.100.0/24'), ['192.0.2.10', GUEST_MAC, '198.51.100.0/24']);
check('several, without one', deviceAddresses('192.0.2.10,192.0.2.11'), ['192.0.2.10', '192.0.2.11']);
check('an address entered twice counts once', deviceAddresses('192.0.2.10, 192.0.2.10'), ['192.0.2.10']);
check('a MAC entered twice counts once, whatever its case',
    deviceAddresses('00:00:5E:00:53:02, ' . GUEST_MAC), ['00:00:5E:00:53:02']);
check('spaces and empty entries are nothing', deviceAddresses(' 192.0.2.10 ,, '), ['192.0.2.10']);
check('an empty field is no address', deviceAddresses(''), []);

/* ---- what pf is given ---------------------------------------------------- */

$asked = [];
$seen = [];                 /* the MACs the firewall sees now, each with its addresses */
$lookup = function (string $mac) use (&$asked, &$seen): array {
    $asked[] = $mac;
    return $seen[$mac] ?? [];
};

check('an IP is itself', deviceTargets(['192.0.2.10'], $lookup), [['192.0.2.10'], []]);
check('several IPs are all matched',
    deviceTargets(['192.0.2.10', '192.0.2.11'], $lookup), [['192.0.2.10', '192.0.2.11'], []]);
check('no MAC was looked up for an IP', $asked, []);

$seen = [GUEST_MAC => ['198.51.100.20']];
check('an IP and a MAC in use: both are matched',
    deviceTargets(['192.0.2.10', GUEST_MAC], $lookup), [['192.0.2.10', '198.51.100.20'], []]);
check('an IP and a MAC not seen: the IP is matched, the MAC reported',
    deviceTargets(['192.0.2.10', HOME_MAC], $lookup), [['192.0.2.10'], [HOME_MAC]]);
check('a MAC not seen before one that is: the second is still matched',
    deviceTargets([HOME_MAC, GUEST_MAC], $lookup), [['198.51.100.20'], [HOME_MAC]]);
check('only MACs not seen: nothing to match, all reported',
    deviceTargets([HOME_MAC, '00:00:5e:00:53:03'], $lookup), [[], [HOME_MAC, '00:00:5e:00:53:03']]);

$seen = [HOME_MAC => ['192.0.2.10'], GUEST_MAC => ['198.51.100.20', '198.51.100.21']];
check('a MAC holding an address also entered: that address once',
    deviceTargets(['192.0.2.10', HOME_MAC], $lookup), [['192.0.2.10'], []]);
check('a MAC holding two addresses: both',
    deviceTargets([GUEST_MAC], $lookup), [['198.51.100.20', '198.51.100.21'], []]);
check('each in the form pf keeps, and once',
    deviceTargets(['192.0.2.10/24', '192.0.2.0/24', '198.51.100.7/32', '198.51.100.7'], $lookup),
    [['192.0.2.0/24', '198.51.100.7'], []]);
check('no address, nothing to match', deviceTargets([], $lookup), [[], []]);

/* ---- what each block and the status hold --------------------------------- */

$seen = [GUEST_MAC => ['198.51.100.20']];
$all = '192.0.2.10, ' . GUEST_MAC . ', ' . HOME_MAC;
$both = ['192.0.2.10', '198.51.100.20'];
$resolve = function (array ...$devices) use ($lookup): array {
    $items = [];
    foreach ($devices as $i => $set) {
        $items["uuid-$i"] = new Device($set);
    }
    return resolveDevices($items, true, $lookup);
};
$sets = fn(array $r): array => array_map('array_keys', $r['blocked']);

$r = $resolve(['address' => $all, 'mode' => 'block', 'messaging' => 'on', 'gaming' => 'on']);
check('blocked: every address seen now is in all three blocks',
    $sets($r), ['internet' => $both, 'messaging' => $both, 'gaming' => $both]);
check('blocked: the status holds the list, what it matches and the MAC not seen', array_intersect_key($r['devices'][0],
    array_flip(['uuid', 'address', 'is_mac', 'resolved', 'unresolved', 'blocked', 'reason'])),
    ['uuid' => 'uuid-0', 'address' => $all, 'is_mac' => true, 'resolved' => '192.0.2.10, 198.51.100.20',
     'unresolved' => [HOME_MAC], 'blocked' => true, 'reason' => 'always blocked']);

check('allowed, with messaging denied: in the messaging block alone',
    $sets($resolve(['address' => $all, 'messaging' => 'on'])), ['internet' => [], 'messaging' => $both, 'gaming' => []]);
check('allowed, with gaming denied: in the gaming block alone',
    $sets($resolve(['address' => $all, 'gaming' => 'on'])), ['internet' => [], 'messaging' => [], 'gaming' => $both]);
check('an override blocks every address, over an allowed mode',
    $sets($resolve(['address' => $all, 'override' => 'block']))['internet'], $both);
check('an override allows every address, over a blocked mode',
    $sets($resolve(['address' => $all, 'mode' => 'block', 'override' => 'allow']))['internet'], []);
check('the messaging switch blocks every address from messaging alone, over Not blocked',
    $sets($resolve(['address' => $all, 'messaging_override' => 'block'])),
    ['internet' => [], 'messaging' => $both, 'gaming' => []]);
check('the gaming switch blocks every address from gaming alone, over Not blocked',
    $sets($resolve(['address' => $all, 'gaming_override' => 'block'])),
    ['internet' => [], 'messaging' => [], 'gaming' => $both]);
$denied = ['address' => $all, 'messaging' => 'on', 'gaming' => 'on'];
check('the messaging switch allows messaging alone, over Blocked',
    $sets($resolve($denied + ['messaging_override' => 'allow'])), ['internet' => [], 'messaging' => [], 'gaming' => $both]);
check('the gaming switch allows gaming alone, over Blocked',
    $sets($resolve($denied + ['gaming_override' => 'allow'])), ['internet' => [], 'messaging' => $both, 'gaming' => []]);
check('the internet switch leaves messaging and gaming as they are',
    $sets($resolve($denied + ['override' => 'allow'])), ['internet' => [], 'messaging' => $both, 'gaming' => $both]);
$r = $resolve($denied + ['messaging_override' => 'allow', 'gaming_override' => 'block']);
check('the status holds each switch beside its setting, and why', array_intersect_key($r['devices'][0], array_flip(
    ['messaging', 'messaging_override', 'messaging_blocked', 'messaging_reason',
     'gaming', 'gaming_override', 'gaming_blocked', 'gaming_reason'])),
    ['messaging' => 'on', 'messaging_override' => 'allow', 'messaging_blocked' => false,
     'messaging_reason' => 'messaging override: allow',
     'gaming' => 'on', 'gaming_override' => 'block', 'gaming_blocked' => true, 'gaming_reason' => 'gaming override: block']);
/* what the setting alone gives now, for the switch to go back to without an override */
$hours = ['weekdays' => 'mon,tue,wed,thu,fri,sat,sun', 'allow_from' => '00:00', 'allow_to' => '00:00'];     /* all day */
$alone = function (array $set) use ($resolve): array {
    $d = $resolve($set + ['address' => '192.0.2.10'])['devices'][0];
    return [$d['messaging_setting_blocks'], $d['gaming_setting_blocks']];
};
foreach (['none', 'allow', 'block'] as $o) {
    $by = ['messaging_override' => $o, 'gaming_override' => $o];
    check("what the settings give by themselves, whatever the switches say ($o)", [
        $alone($by + ['messaging' => 'on']), $alone($by + ['gaming' => 'on']),
        $alone($by + ['messaging' => 'schedule', 'gaming' => 'schedule']),
        $alone($by + ['messaging' => 'schedule', 'gaming' => 'schedule'] + $hours),
    ], [[true, false], [false, true], [true, true], [false, false]]);
}
$internetAlone = fn(array $set): bool => $resolve($set + ['address' => '192.0.2.10'])['devices'][0]['setting_blocks'];
foreach (['none', 'allow', 'block'] as $o) {
    check("what Mode and the hours give by themselves, whatever the internet switch says ($o)", [
        $internetAlone(['override' => $o]), $internetAlone(['override' => $o, 'mode' => 'block']),
        $internetAlone(['override' => $o, 'mode' => 'schedule']),
        $internetAlone(['override' => $o, 'mode' => 'schedule'] + $hours),
        $internetAlone(['override' => $o, 'mode' => 'block', 'enabled' => '0']),
    ], [false, true, true, false, false]);
}
check('outside its hours every address is blocked', $sets($resolve(['address' => $all, 'mode' => 'schedule']))['internet'], $both);

check('two devices: the blocks hold the addresses of those blocked',
    $sets($resolve(['address' => $all, 'mode' => 'block'], ['address' => '192.0.2.30, 192.0.2.31'],
        ['address' => '192.0.2.40, 192.0.2.41', 'mode' => 'block']))['internet'],
    [...$both, '192.0.2.40', '192.0.2.41']);

$r = $resolve(['address' => HOME_MAC . ', 00:00:5e:00:53:03', 'mode' => 'block', 'messaging' => 'on', 'gaming' => 'off']);
$note = ' (MAC not currently resolvable)';
check('blocked with no address seen: nothing in the blocks, and each block says so',
    [$sets($r), $r['devices'][0]['resolved'], str_ends_with($r['devices'][0]['reason'], $note),
     str_ends_with($r['devices'][0]['messaging_reason'], $note), str_ends_with($r['devices'][0]['gaming_reason'], $note)],
    [['internet' => [], 'messaging' => [], 'gaming' => []], '', true, true, false]);
check('a list without a MAC is not marked as one',
    $resolve(['address' => '192.0.2.10, 192.0.2.11'])['devices'][0]['is_mac'], false);

check('messaging and gaming are in use once a device uses them', [
    $resolve(['address' => $all])['in_use'],
    $resolve(['address' => $all, 'messaging' => 'schedule'], ['address' => '192.0.2.30'])['in_use'],
    $resolve(['address' => $all, 'gaming' => 'on'], ['address' => '192.0.2.30'])['in_use'],
    $resolve(['address' => $all, 'gaming' => 'on', 'messaging' => 'on', 'enabled' => '0'])['in_use'],
], [['messaging' => false, 'gaming' => false], ['messaging' => true, 'gaming' => false],
    ['messaging' => false, 'gaming' => true], ['messaging' => false, 'gaming' => false]]);
/* or the server lists would not be loaded for a device blocked by its switch alone */
check('a switch that blocks uses messaging or gaming too, unless the device is disabled', [
    $resolve(['address' => $all, 'messaging_override' => 'block'], ['address' => '192.0.2.30'])['in_use'],
    $resolve(['address' => $all, 'gaming_override' => 'block'], ['address' => '192.0.2.30'])['in_use'],
    $resolve(['address' => $all, 'messaging_override' => 'allow', 'gaming_override' => 'allow'])['in_use'],
    $resolve(['address' => $all, 'messaging_override' => 'block', 'gaming_override' => 'block', 'enabled' => '0'])['in_use'],
], [['messaging' => true, 'gaming' => false], ['messaging' => false, 'gaming' => true],
    ['messaging' => false, 'gaming' => false], ['messaging' => false, 'gaming' => false]]);

/* ---- what the settings accept -------------------------------------------- */

$xml = simplexml_load_file($base . 'mvc/app/models/OPNsense/ParentalControl/ParentalControl.xml');
$mask = trim((string)$xml->items->devices->address->Mask);
$accepted = [
    '192.0.2.10', '192.0.2.0/24', '192.0.2.10/32', HOME_MAC, '00:00:5E:00:53:01',
    '192.0.2.10,192.0.2.11', '192.0.2.10, ' . GUEST_MAC, GUEST_MAC . ' , 192.0.2.10',
    '192.0.2.10, 198.51.100.0/24, ' . HOME_MAC . ', ' . GUEST_MAC,
];
foreach ($accepted as $value) {
    check("accepted: $value", preg_match($mask, $value), 1);
}
$refused = [
    '', ',', '192.0.2.10,', ',192.0.2.10', '192.0.2.10,,192.0.2.11', '192.0.2.10 192.0.2.11',
    '192.0.2.10;192.0.2.11', '192.0.2.256', '192.0.2.10, 192.0.2.256', '192.0.2.10, tablet', '192.0.2.0/33',
    '192.0.2.10, 00:00:5e:00:53', '2001:db8::1', '192.0.2.10, 2001:db8::1',
];
foreach ($refused as $value) {
    check("refused: '$value'", preg_match($mask, $value), 0);
}

/* the three switches take the same values and start without an override */
$values = fn(string $field): array => [array_keys((array)$xml->items->devices->$field->OptionValues),
    (string)$xml->items->devices->$field->Default, (string)$xml->items->devices->$field->Required];
foreach (['override', 'messaging_override', 'gaming_override'] as $field) {
    check("settings: $field is none, allow or block, and none at first",
        $values($field), [['none', 'allow', 'block'], 'none', 'Y']);
}

/* what is accepted is read as that many addresses, none of them left out later */
check('every accepted address is one pf or the MAC lookup takes', array_values(array_filter(
    array_merge(...array_map('deviceAddresses', $accepted)),
    fn(string $a): bool => !isMac($a) && !isIpv4Cidr($a)
)), []);

printf("\n%d passed, %d failed\n", $pass, $fail);
exit($fail === 0 ? 0 : 1);
