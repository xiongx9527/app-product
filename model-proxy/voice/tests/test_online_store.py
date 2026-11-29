"""在线会话存储（online_store）单测：内存后端基本行为。

Redis 后端在容器里通过端到端验证；这里用纯内存路径覆盖 CRUD / 过期 / 清账号语义。
"""
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import online_store


class OnlineStoreTest(unittest.TestCase):
    def setUp(self):
        # 强制走内存后端：禁用 Redis URL，并重置内部 client / 退避时间戳
        self._old_env = os.environ.get("REDIS_URL")
        os.environ["REDIS_URL"] = ""
        st = online_store._store
        st._client = None
        st._bad_ts = 0.0
        with st._lock:
            st._mem.clear()

    def tearDown(self):
        if self._old_env is None:
            os.environ.pop("REDIS_URL", None)
        else:
            os.environ["REDIS_URL"] = self._old_env

    def test_create_get_remove(self):
        now = int(time.time())
        online_store.create("tok-abcdef1234", "admin", now, now + 60)
        rec = online_store.get("tok-abcdef1234")
        self.assertIsNotNone(rec)
        self.assertEqual(rec["username"], "admin")
        self.assertEqual(online_store.backend(), "memory")
        online_store.remove("tok-abcdef1234")
        self.assertIsNone(online_store.get("tok-abcdef1234"))

    def test_expired_session_invalid(self):
        now = int(time.time())
        online_store.create("tok-expired001", "admin", now - 100, now - 1)
        self.assertIsNone(online_store.get("tok-expired001"))

    def test_renew_extends_expiry(self):
        import time as _t
        now = int(_t.time())
        online_store.create("tok-renew0001", "admin", now, now + 10)
        before = online_store.get("tok-renew0001")["expires_at"]
        # 续 60 秒，到期时间应被抬高
        self.assertTrue(online_store.renew("tok-renew0001", 60))
        after = online_store.get("tok-renew0001")["expires_at"]
        self.assertGreaterEqual(after, before + 45)
        # 过期会话不续期
        online_store.create("tok-renewdead", "admin", now - 100, now - 1)
        self.assertFalse(online_store.renew("tok-renewdead", 60))

    def test_list_active_and_is_me_sid(self):
        now = int(time.time())
        online_store.create("tok-11111111aaaa", "admin", now, now + 60)
        online_store.create("tok-22222222bbbb", "viewer", now + 1, now + 60)
        rows = online_store.list_active()
        self.assertEqual(len(rows), 2)
        self.assertTrue(all(r["sid"] == r["sid"][:8] for r in rows))
        self.assertEqual(rows[0]["username"], "viewer")  # created_at 倒序

    def test_remove_by_username(self):
        now = int(time.time())
        online_store.create("tok-user-a0001", "alice", now, now + 60)
        online_store.create("tok-user-a0002", "alice", now, now + 60)
        online_store.create("tok-user-b0001", "bob", now, now + 60)
        online_store.remove_by_username("alice")
        self.assertIsNone(online_store.get("tok-user-a0001"))
        self.assertIsNone(online_store.get("tok-user-a0002"))
        self.assertIsNotNone(online_store.get("tok-user-b0001"))

    def test_remove_by_sid(self):
        now = int(time.time())
        online_store.create("tok-sidmatch01", "admin", now, now + 60)
        self.assertTrue(online_store.remove_by_sid("tok-sidm"))
        self.assertIsNone(online_store.get("tok-sidmatch01"))


if __name__ == "__main__":
    unittest.main(verbosity=2)
