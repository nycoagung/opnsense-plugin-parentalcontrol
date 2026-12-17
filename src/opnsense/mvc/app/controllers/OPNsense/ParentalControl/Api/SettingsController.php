<?php

namespace OPNsense\ParentalControl\Api;

use OPNsense\Base\ApiMutableModelControllerBase;
use OPNsense\Core\Backend;
use OPNsense\Core\Config;

/**
 * CRUD for the device list, the game list and general settings.
 *
 * Schedule evaluation deliberately lives in scripts/sync.php rather than here,
 * so the widget, the settings page and the cron run all resolve a device's
 * state through exactly one implementation.
 */
class SettingsController extends ApiMutableModelControllerBase
{
    protected static $internalModelName = 'parentalcontrol';
    protected static $internalModelClass = '\OPNsense\ParentalControl\ParentalControl';

    public function searchDeviceAction(): array
    {
        return $this->searchBase(
            'devices',
            ['enabled', 'name', 'address', 'mode', 'weekdays', 'allow_from', 'allow_to',
             'override', 'messaging', 'messaging_override', 'gaming', 'gaming_override', 'description']
        );
    }

    public function getDeviceAction(?string $uuid = null): array
    {
        return $this->getBase('device', 'devices', $uuid);
    }

    public function addDeviceAction(): array
    {
        return $this->addBase('device', 'devices');
    }

    public function setDeviceAction(string $uuid): array
    {
        return $this->setBase('device', 'devices', $uuid);
    }

    public function delDeviceAction(string $uuid): array
    {
        return $this->delBase('devices', $uuid);
    }

    public function toggleDeviceAction(string $uuid, ?string $enabled = null): array
    {
        return $this->toggleBase('devices', $uuid, $enabled);
    }

    /** @return array<string, mixed> */
    public function searchGameAction(): array
    {
        return $this->searchBase('games', ['enabled', 'name', 'hosts', 'proxy_hosts', 'ranges']);
    }

    /** @return array<string, mixed> */
    public function getGameAction(?string $uuid = null): array
    {
        return $this->getBase('game', 'games', $uuid);
    }

    /** @return array<string, mixed> */
    public function addGameAction(): array
    {
        return $this->addBase('game', 'games');
    }

    /** @return array<string, mixed> */
    public function setGameAction(string $uuid): array
    {
        return $this->setBase('game', 'games', $uuid);
    }

    /** @return array<string, mixed> */
    public function delGameAction(string $uuid): array
    {
        return $this->delBase('games', $uuid);
    }

    /** @return array<string, mixed> */
    public function toggleGameAction(string $uuid, ?string $enabled = null): array
    {
        return $this->toggleBase('games', $uuid, $enabled);
    }

    /** what the dashboard widget sets: for each its setting, the values of that, and its override */
    private const SWITCHES = [
        'internet' => ['mode', ['allow', 'block', 'schedule'], 'override'],
        'messaging' => ['messaging', ['off', 'on', 'schedule'], 'messaging_override'],
        'gaming' => ['gaming', ['off', 'on', 'schedule'], 'gaming_override'],
    ];

    /**
     * Set when a device's internet, messaging or gaming is blocked: never, always, or
     * outside its allowed hours. This is what the dashboard widget's choices call. It is
     * the device's own setting; its override is cleared, since that would win over it.
     *
     * The sync that applies it runs in the background: while a device uses the messaging
     * or gaming block a run takes many seconds, and the dashboard gives a request 5
     * seconds before it sends it again. The widget then reads the status, which the saved
     * setting already decides.
     *
     * @return array<string, string>
     */
    public function setBlockAction(?string $uuid = null): array
    {
        if (!$this->request->isPost()) {
            return ['result' => 'failed', 'message' => 'POST required'];
        }
        $switch = $this->request->getPost('switch', 'striptags', '');
        if (!is_string($switch) || !isset(self::SWITCHES[$switch])) {
            return ['result' => 'failed', 'message' => 'unknown switch'];
        }
        [$field, $settings, $override] = self::SWITCHES[$switch];
        $setting = $this->request->getPost('setting', 'striptags', '');
        if (!in_array($setting, $settings, true)) {
            return ['result' => 'failed', 'message' => 'invalid setting'];
        }
        /* held before the model is read, as core's own set actions do: two changes
           made together would each save the whole configuration as they read it */
        Config::getInstance()->lock();
        $node = $this->getModel()->getNodeByReference('devices.' . $uuid);
        if ($node === null) {
            return ['result' => 'failed', 'message' => 'unknown device'];
        }
        $node->$field = $setting;
        $node->$override = 'none';
        $validation = $this->getModel()->performValidation();
        if ($validation->count() > 0) {
            return ['result' => 'failed', 'message' => 'validation failed'];
        }
        $this->save();
        $backend = new Backend();
        $backend->configdRun('parentalcontrol sync', true);
        return ['result' => 'saved', 'setting' => $setting];
    }
}
