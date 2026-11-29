"""MCP 调用重试配置/可重试判定单测。"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import mcp_gateway


class McpRetryTest(unittest.TestCase):
    def test_is_retryable(self):
        self.assertTrue(mcp_gateway._is_retryable(None))   # 网络错误
        self.assertTrue(mcp_gateway._is_retryable(429))
        self.assertTrue(mcp_gateway._is_retryable(500))
        self.assertTrue(mcp_gateway._is_retryable(503))
        self.assertFalse(mcp_gateway._is_retryable(400))   # 4xx 业务错误不重试
        self.assertFalse(mcp_gateway._is_retryable(404))
        self.assertFalse(mcp_gateway._is_retryable(200))

    def test_mcp_enabled(self):
        self.assertTrue(mcp_gateway._mcp_enabled())

    def test_retry_config_defaults(self):
        times, backoff = mcp_gateway._retry_config()
        self.assertGreaterEqual(times, 0)
        self.assertLessEqual(times, 5)
        self.assertGreaterEqual(backoff, 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
