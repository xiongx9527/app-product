"""A2A 中转网关单测：卡片 url 重写 / 兜底卡片 / JSON-RPC 方法分派 / stream 降级。"""
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import a2a_gateway


class A2aGatewayTest(unittest.TestCase):
    def test_synthetic_card_shape(self):
        card = a2a_gateway._synthetic_card(
            "dify", {"description": "My agent", "capabilities_json": '{"version":"2.0"}'})
        self.assertEqual(card["name"], "dify")
        self.assertEqual(card["description"], "My agent")
        self.assertEqual(card["version"], "2.0")
        self.assertTrue(card["skills"])

    def test_headers_of(self):
        h = a2a_gateway._headers_of({"headers_json": '{"Authorization":"Bearer x","X":"1"}'})
        self.assertEqual(h, {"Authorization": "Bearer x", "X": "1"})

    def test_public_base_from_host(self):
        class Url:
            scheme = "http"
        class Req:
            headers = {"host": "example.com:19529"}
            url = Url()
        # host 兜底
        self.assertEqual(a2a_gateway._public_base(Req()), "http://example.com:19529")
        # x-forwarded-host 优先
        class Req2(Req):
            headers = {"host": "internal:19529", "x-forwarded-host": "public.example.com"}
        self.assertEqual(a2a_gateway._public_base(Req2()), "http://public.example.com")

    def test_cache_invalidate(self):
        a2a_gateway._agents_cache = {"x": {"name": "x"}}
        a2a_gateway._agents_cache_ts = 999999.0
        a2a_gateway.invalidate_cache()
        self.assertEqual(a2a_gateway._agents_cache_ts, 0.0)

    def test_retryable_status(self):
        self.assertTrue(a2a_gateway._retryable_status(429))
        self.assertTrue(a2a_gateway._retryable_status(500))
        self.assertTrue(a2a_gateway._retryable_status(503))
        self.assertFalse(a2a_gateway._retryable_status(400))
        self.assertFalse(a2a_gateway._retryable_status(200))

    def test_a2a_enabled(self):
        # 缺省为启用
        self.assertTrue(a2a_gateway._a2a_enabled())

    def test_retry_config(self):
        times, backoff = a2a_gateway._retry_config()
        self.assertGreaterEqual(times, 0)
        self.assertLessEqual(times, 5)
        self.assertGreaterEqual(backoff, 0)

    def test_jsonrpc_error_shape(self):
        resp = a2a_gateway._jsonrpc_error(7, -32601, "Method not found")
        import json
        body = json.loads(resp.body)
        self.assertEqual(body["id"], 7)
        self.assertEqual(body["error"]["code"], -32601)
        self.assertEqual(body["jsonrpc"], "2.0")


if __name__ == "__main__":
    unittest.main(verbosity=2)
