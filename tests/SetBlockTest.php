#!/usr/local/bin/php
<?php
/**
 * setBlockAction(), the call behind the dashboard widget's choices: it saves the
 * device's setting, clears its override, and starts the sync in the background, so it
 * answers at once. A sync can run for many seconds while devices use the messaging or
 * gaming block, and the dashboard gives a request 5 seconds before it sends it again.
 *
 * Needs plain PHP; no OPNsense: the controller's base class, its request, its model
 * and core's configd client are stood in for below.
 *
 *   php tests/SetBlockTest.php
 */

namespace OPNsense\Core {
    class Backend
    {
        /** @var list<array{string, bool}> every configd call, with its detach flag */
        public static array $calls = [];

        public function configdRun($event, $detach = false, $timeout = 120, $connect_timeout = 10)
        {
            self::$calls[] = [$event, $detach];
            return $detach ? '' : 'OK';
        }
    }
}

namespace OPNsense\Core {
    /** config.xml: lock() holds it and reads it again, as core's does */
    class Config
    {
        public static bool $held = false;
        private static ?Config $instance = null;
        public static function getInstance(): Config { return self::$instance ??= new self(); }
        public function lock($reload = true) { self::$held = true; return $this; }
    }
}

namespace OPNsense\Base {
    class ApiMutableModelControllerBase
    {
        public $request;
        public $model;
        public int $saves = 0;
        /** was config.xml held when the model was first built from it? */
        public ?bool $heldForModel = null;

        public function getModel()
        {
            $this->heldForModel ??= \OPNsense\Core\Config::$held;
            return $this->model;
        }

        protected function save()
        {
            $this->saves++;
            return ['result' => 'saved'];
        }
    }
}

namespace {
    require __DIR__ . '/../src/opnsense/mvc/app/controllers/OPNsense/ParentalControl/Api/SettingsController.php';

    use OPNsense\Core\Backend;
    use OPNsense\Core\Config;
    use OPNsense\ParentalControl\Api\SettingsController;

    final class FakeRequest
    {
        public function __construct(private bool $post, private array $fields) {}
        public function isPost(): bool { return $this->post; }
        public function getPost($name, $filter = null, $default = null) { return $this->fields[$name] ?? $default; }
    }

    final class FakeModel
    {
        /** @var array<string, object> devices by uuid */
        public array $devices = [];
        public function getNodeByReference(string $ref) { return $this->devices[substr($ref, strlen('devices.'))] ?? null; }
        /** @var list<string> what performValidation() finds wrong */
        public array $wrong = [];
        public function performValidation() { return new ArrayObject($this->wrong); }
    }

    const DEVICE = ['mode' => 'schedule', 'messaging' => 'off', 'gaming' => 'off',
        'override' => 'block', 'messaging_override' => 'allow', 'gaming_override' => 'block'];

    /** a controller with one device, asked by POST (or not) with these fields */
    function controller(bool $post, array $fields): SettingsController
    {
        $c = new SettingsController();
        $c->request = new FakeRequest($post, $fields);
        $c->model = new FakeModel();
        $c->model->devices['dev-1'] = (object)DEVICE;
        Backend::$calls = [];
        Config::$held = false;
        return $c;
    }

    $pass = $fail = 0;
    function check(string $name, bool $ok, string $detail = ''): void
    {
        global $pass, $fail;
        if ($ok) {
            $pass++;
            printf("  pass  %s\n", $name);
        } else {
            $fail++;
            printf("  FAIL  %s  :: %s\n", $name, $detail);
        }
    }

    /* a choice is the device's own setting, and an override would win over it */
    foreach (['internet' => ['mode', 'override', ['allow', 'block', 'schedule']],
        'messaging' => ['messaging', 'messaging_override', ['off', 'on', 'schedule']],
        'gaming' => ['gaming', 'gaming_override', ['off', 'on', 'schedule']]] as $switch => [$field, $override, $settings]) {
        foreach ($settings as $setting) {
            $c = controller(true, ['switch' => $switch, 'setting' => $setting]);
            $out = $c->setBlockAction('dev-1');
            check("$switch '$setting' is saved as the device's setting, its override cleared and no other touched",
                $out === ['result' => 'saved', 'setting' => $setting]
                && (array)$c->model->devices['dev-1'] === array_merge(DEVICE, [$field => $setting, $override => 'none'])
                && $c->saves === 1 && $c->heldForModel === true && Backend::$calls === [['parentalcontrol sync', true]],
                json_encode([$out, $c->model->devices['dev-1'], Backend::$calls]));
        }
    }
    $refused = [
        'a choice for an unknown switch' => [true, ['switch' => 'name', 'setting' => 'block'], 'dev-1'],
        'a choice for no switch'    => [true, ['setting' => 'block'], 'dev-1'],
        'a choice for a list of switches' => [true, ['switch' => ['internet'], 'setting' => 'block'], 'dev-1'],
        'no choice'                 => [true, ['switch' => 'internet'], 'dev-1'],
        'a list of choices'         => [true, ['switch' => 'internet', 'setting' => ['block']], 'dev-1'],
        "messaging's word for the internet" => [true, ['switch' => 'internet', 'setting' => 'on'], 'dev-1'],
        "the internet's word for gaming" => [true, ['switch' => 'gaming', 'setting' => 'block'], 'dev-1'],
        'a choice by GET'           => [false, ['switch' => 'internet', 'setting' => 'block'], 'dev-1'],
        'a choice for an unknown device' => [true, ['switch' => 'internet', 'setting' => 'block'], 'dev-9'],
    ];
    foreach ($refused as $name => [$post, $fields, $uuid]) {
        $c = controller($post, $fields);
        $out = $c->setBlockAction($uuid);
        check("$name is refused, with nothing saved or synced", ($out['result'] ?? '') === 'failed'
            && $c->saves === 0 && Backend::$calls === [] && (array)$c->model->devices['dev-1'] === DEVICE,
            json_encode([$out, $c->saves, Backend::$calls]));
    }

    $c = controller(true, ['switch' => 'internet', 'setting' => 'block']);
    $c->model->wrong = ['devices.dev-1.address'];
    $out = $c->setBlockAction('dev-1');
    check('settings that do not validate are not saved or synced', ($out['result'] ?? '') === 'failed'
        && $c->saves === 0 && Backend::$calls === [], json_encode([$out, $c->saves, Backend::$calls]));

    printf("\n%d passed, %d failed\n", $pass, $fail);
    exit($fail === 0 ? 0 : 1);
}
