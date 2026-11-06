"""Import this first in a test of a feature the team's settings may switch off.

The shipped defaults are the owner's settings (config.TEAM_DEFAULTS), and a PC's own settings.json
can differ again. A test of the forge, the MCP tools or the caches must test the forge, the MCP
tools or the caches, so every key the team sets reads its plain default here, whatever the PC says.
"""
from asset_studio import config

_get = config.Settings.get


def _pinned(self, key, default=None):
    if key in config.TEAM_DEFAULTS:
        return config.BASE_DEFAULTS.get(key, default)
    return _get(self, key, default)


config.Settings.get = _pinned
