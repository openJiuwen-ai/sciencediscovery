# Copyright (C) 2026-2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0
"""A run-private ScienceDiscovery model must still yield a storable cron job.

The platform runs each turn on a private model connection, so the run's real
model name is deliberately absent from JiuwenSwarm's global catalog. A scheduled
task that inherits that name used to fail validation with `Unknown model`. The
0022 patch makes the cron model validation fall back to the platform alias,
which the adapter serves on `/llm/default/v1` even with no run in flight.
"""
import unittest
from unittest.mock import patch

from jiuwenswarm.agents.harness.common.tools.cron.cron_runtime import _CronToolsCronBackend
from jiuwenswarm.gateway.cron.models import PLATFORM_DEFAULT_ALIAS, validate_cron_model


class _Context:
    def __init__(self, session_id="s-1", metadata=None):
        self.session_id = session_id
        self.metadata = metadata or {}


class CronPlatformModelTests(unittest.TestCase):
    def test_the_platform_alias_validates_without_a_config_entry(self):
        with patch("jiuwenswarm.common.config.get_model_config", return_value=None), \
                patch("jiuwenswarm.common.config.get_model_names", return_value=[]):
            self.assertEqual(validate_cron_model(PLATFORM_DEFAULT_ALIAS), PLATFORM_DEFAULT_ALIAS)
            self.assertEqual(validate_cron_model(f"  {PLATFORM_DEFAULT_ALIAS}  "), PLATFORM_DEFAULT_ALIAS)

    def test_a_run_private_session_model_falls_back_to_the_alias(self):
        payload = {"name": "nightly"}
        with patch("jiuwenswarm.common.config.get_model_config", return_value=None), \
                patch("jiuwenswarm.common.config.get_model_names", return_value=[]), \
                patch("jiuwenswarm.server.runtime.session.session_metadata.get_session_metadata",
                      return_value={"model": "windows-fixture-custom-second"}):
            out = _CronToolsCronBackend._inherit_session_model(payload, _Context())
        self.assertEqual(out["model_name"], PLATFORM_DEFAULT_ALIAS)
        self.assertNotIn("model_name", payload, "the caller's payload is not mutated")

    def test_an_unknown_model_name_still_raises_at_the_validator(self):
        # The validator keeps refusing names it cannot resolve; the fallback is
        # applied by the callers that know the name came from a run's session,
        # so a user's typo is still reported rather than silently swapped.
        with patch("jiuwenswarm.common.config.get_model_config", return_value=None), \
                patch("jiuwenswarm.common.config.get_model_names", return_value=["other"]):
            with self.assertRaises(ValueError):
                validate_cron_model("not-a-model")


if __name__ == "__main__":
    unittest.main()
