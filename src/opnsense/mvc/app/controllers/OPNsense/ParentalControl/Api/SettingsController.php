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

    /** the dashboard widget's switches, each with the override it writes */
    private const SWITCHES = [
        'internet' => 'override',
        'messaging' => 'messaging_override',
        'gaming' => 'gaming_override',
    ];

    /**
     * Set one of a device's manual overrides and start a sync to apply it. This is what
     * the dashboard widget's on/off switches call. A request that names no switch means
     * the internet's: a dashboard opened before the update still sends those. The sync
     * runs in the background: while a device uses the messaging or gaming block a run
     * takes many seconds, and the dashboard gives a request 5 seconds before it sends it
     * again. The widget then reads the status, which the saved override already decides.
     */
    public function setOverrideAction(?string $uuid = null): array
    {
        if (!$this->request->isPost()) {
            return ['result' => 'failed', 'message' => 'POST required'];
        }
        $value = $this->request->getPost('override', 'striptags', 'none');
        if (!in_array($value, ['none', 'allow', 'block'], true)) {
            return ['result' => 'failed', 'message' => 'invalid override'];
        }
        $switch = $this->request->getPost('switch', 'striptags', 'internet');
        $field = is_string($switch) ? (self::SWITCHES[$switch] ?? null) : null;
        if ($field === null) {
            return ['result' => 'failed', 'message' => 'unknown switch'];
        }
        /* held before the model is read, as core's own set actions do: two switches
           pressed together would each save the whole configuration as they read it */
        Config::getInstance()->lock();
        $node = $this->getModel()->getNodeByReference('devices.' . $uuid);
        if ($node === null) {
            return ['result' => 'failed', 'message' => 'unknown device'];
        }
        $node->$field = $value;
        $validation = $this->getModel()->performValidation();
        if ($validation->count() > 0) {
            return ['result' => 'failed', 'message' => 'validation failed'];
        }
        $this->save();
        $backend = new Backend();
        $backend->configdRun('parentalcontrol sync', true);
        return ['result' => 'saved', 'override' => $value];
    }
}
