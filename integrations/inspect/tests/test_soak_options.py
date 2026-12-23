import os
import unittest
from unittest.mock import patch

from soak import parse_options


class SoakOptionsTest(unittest.TestCase):
    @patch.dict(os.environ, {}, clear=True)
    def test_default_and_legacy(self):
        current = parse_options(["120"])
        self.assertTrue(current.adaptive and current.defer_identity)
        legacy = parse_options(["120", "--no-adaptive", "--no-defer-identity"])
        self.assertFalse(legacy.adaptive)
        self.assertFalse(legacy.defer_identity)

    def test_cli_overrides_environment(self):
        for value in ("0", "invalid"):
            with patch.dict(os.environ, GLOBALSTACK_GRADER_DEFER_IDENTITY=value):
                self.assertFalse(parse_options(["120"]).defer_identity)
                self.assertTrue(parse_options(["120", "--defer-identity"]).defer_identity)
