#!/usr/local/bin/php
<?php
/**
 * The addresses a device is entered with: one, or several separated by commas. How
 * they are read, which of them pf is given to match, and what the settings accept.
 *
 * Runs anywhere PHP does - no OPNsense, no firewall.
 *
 *   php tests/AddressTest.php
 */

$base = __DIR__ . '/../src/opnsense/';
require_once $base . 'scripts/OPNsense/ParentalControl/lib/messaging.php';

/* the functions under test, loaded without running the enforcement script */
$src = (string)file_get_contents($base . 'scripts/OPNsense/ParentalControl/sync.php');
foreach (['isMac', 'deviceAddresses', 'deviceTargets'] as $name) {
    if (!preg_match('/^function ' . $name . '\(.*?\n\}/sm', $src, $m)) {
        echo "could not extract $name\n";
        exit(1);
    }
    eval($m[0]);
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

/* what is accepted is read as that many addresses, none of them left out later */
check('every accepted address is one pf or the MAC lookup takes', array_values(array_filter(
    array_merge(...array_map('deviceAddresses', $accepted)),
    fn(string $a): bool => !isMac($a) && !isIpv4Cidr($a)
)), []);

printf("\n%d passed, %d failed\n", $pass, $fail);
exit($fail === 0 ? 0 : 1);
