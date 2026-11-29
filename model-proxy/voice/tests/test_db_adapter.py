"""db_adapter 方言转换单测：? → %s、% 转义、DDL 转换、SQL 拆句、_Row 取值。"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import db_adapter


class DbAdapterTest(unittest.TestCase):
    def test_placeholders_simple(self):
        self.assertEqual(db_adapter._convert_placeholders("SELECT * FROM t WHERE a=? AND b=?"),
                         "SELECT * FROM t WHERE a=%s AND b=%s")

    def test_placeholders_skip_string_literal(self):
        # 字符串字面量里的 ? 不应转换
        self.assertEqual(db_adapter._convert_placeholders("SELECT '?' AS q, ? AS v"),
                         "SELECT '?' AS q, %s AS v")

    def test_percent_in_literal_kept(self):
        # SQLAlchemy 命名参数不依赖 % 格式化，字面量里的 % 原样保留
        self.assertEqual(db_adapter._convert_placeholders("SELECT '%' AS p, ? AS v"),
                         "SELECT '%' AS p, %s AS v")

    def test_named_params(self):
        sql, names = db_adapter.convert_placeholders("SELECT * FROM t WHERE a=? AND b=?")
        self.assertEqual(names, ["p0", "p1"])
        self.assertEqual(sql, "SELECT * FROM t WHERE a=:p0 AND b=:p1")

    def test_named_params_skip_literal(self):
        sql, names = db_adapter.convert_placeholders("SELECT '?' AS q, ? AS v")
        self.assertEqual(names, ["p0"])  # 只有真实占位符被转换
        self.assertTrue(sql.startswith("SELECT '?' AS q, :p0 AS v"))  # 字面量 ? 原样

    def test_like_pattern(self):
        self.assertEqual(db_adapter._convert_placeholders("WHERE name LIKE ?"),
                         "WHERE name LIKE %s")

    def test_ddl_autoincrement(self):
        out = db_adapter.ddl_to_mysql("id INTEGER PRIMARY KEY AUTOINCREMENT")
        self.assertEqual(out, "id BIGINT AUTO_INCREMENT PRIMARY KEY")

    def test_ddl_partial_unique_index(self):
        sql = "CREATE UNIQUE INDEX idx ON admin_users (is_builtin) WHERE is_builtin=1"
        out = db_adapter.ddl_to_mysql(sql)
        self.assertIn("CREATE INDEX idx ON admin_users", out)
        self.assertNotIn("WHERE", out)

    def test_split_script(self):
        parts = db_adapter.split_sql_script("CREATE TABLE a (x INT); CREATE TABLE b (y INT);")
        self.assertEqual(len(parts), 2)
        self.assertIn("CREATE TABLE a", parts[0])
        self.assertIn("CREATE TABLE b", parts[1])

    def test_split_script_respects_semicolon_in_string(self):
        parts = db_adapter.split_sql_script("INSERT INTO t VALUES ('a;b'); SELECT 1;")
        self.assertEqual(len(parts), 2)
        self.assertIn("'a;b'", parts[0])

    def test_row_access(self):
        r = db_adapter._Row(["id", "name"], (1, "alice"))
        self.assertEqual(r["id"], 1)
        self.assertEqual(r[0], 1)
        self.assertEqual(r["name"], "alice")
        self.assertEqual(list(r), [1, "alice"])
        self.assertEqual(r.keys(), ["id", "name"])
        self.assertEqual(dict(r), {"id": 1, "name": "alice"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
