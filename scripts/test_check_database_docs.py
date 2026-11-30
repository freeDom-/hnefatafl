"""Regression tests for the database documentation consistency checker."""

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
import sqlite3
import unittest

import check_database_docs as checker


class DatabaseDocumentationChecks(unittest.TestCase):
    def setUp(self):
        self.connection = sqlite3.connect(":memory:")
        self.connection.executescript(
            """
            CREATE TABLE parent(id TEXT PRIMARY KEY);
            CREATE TABLE link(
                id TEXT PRIMARY KEY,
                parent_id TEXT REFERENCES parent(id) ON DELETE CASCADE
            );
            CREATE TABLE pair(a TEXT NOT NULL, b TEXT NOT NULL, PRIMARY KEY(a, b));
            CREATE TABLE pair_link(
                id TEXT PRIMARY KEY,
                a TEXT NOT NULL,
                b TEXT NOT NULL,
                parent_id TEXT NOT NULL REFERENCES parent(id),
                FOREIGN KEY(a, b) REFERENCES pair(a, b)
            );
            """
        )
        self.connection.execute("PRAGMA user_version=7")
        self.readme = "Current schema version: `7`\n"
        self.model = """# Fixture data model

## Table reference

| Table | Purpose | Primary key | Relationships and constraints |
| --- | --- | --- | --- |
| `parent` | Parent rows | `id` | Primary fixture table. |
| `link` | Link rows | `id` | Child parent FK. |
| `pair` | Composite parent | `a, b` | Composite primary key. |
| `pair_link` | Composite child | `id` | Composite parent FK. |

## Data integrity and lifecycle

Fixture text.

## Declared foreign keys

| Child column(s) | Parent column(s) | Schema nullability | Application requirement | On delete |
| --- | --- | --- | --- | --- |
| `link.parent_id` | `parent.id` | NULL | Optional | CASCADE |
| `pair_link.a`, `pair_link.b` | `pair.a`, `pair.b` | NOT NULL + NOT NULL | Required | NO ACTION |
| `pair_link.parent_id` | `parent.id` | NOT NULL | Required | NO ACTION |

## Application-managed associations

Fixture text.

```mermaid
erDiagram
  parent ||--o{ link : "owns"
  parent {
    TEXT id PK
  }
  link {
    TEXT id PK
    TEXT parent_id FK
  }
  pair ||--o{ pair_link : "composite"
  pair {
    TEXT a PK
    TEXT b PK
  }
  pair_link {
    TEXT id PK
    TEXT a FK
    TEXT b FK
    TEXT parent_id FK
  }
```
"""
        self.version = 7

    def tearDown(self):
        self.connection.close()

    def validate(self, model=None, readme=None):
        checker.validate(
            self.connection,
            model if model is not None else self.model,
            readme if readme is not None else self.readme,
            self.version,
        )

    def row(self, table):
        return next(line for line in self.model.splitlines() if line.startswith(f"| `{table}` |"))

    def replace_row(self, table, replacement):
        return self.model.replace(self.row(table), replacement)

    def assert_failure(self, pattern, **kwargs):
        with self.assertRaisesRegex(checker.DocumentationError, pattern):
            self.validate(**kwargs)

    def test_valid_fixture_passes(self):
        self.validate()

    def test_missing_table_fails(self):
        self.assert_failure(
            "tables missing from the table reference", model=self.replace_row("link", "")
        )

    def test_obsolete_table_fails(self):
        model = self.model.replace(
            "## Data integrity and lifecycle",
            "| `ghost` | Obsolete | `id` | None. |\n\n## Data integrity and lifecycle",
        )
        self.assert_failure("obsolete tables in the table reference", model=model)

    def test_duplicate_canonical_table_fails(self):
        model = self.model.replace(
            self.row("parent"), self.row("parent") + "\n" + self.row("parent")
        )
        self.assert_failure("duplicate canonical table row: parent", model=model)

    def test_incorrect_primary_key_fails(self):
        model = self.replace_row(
            "parent",
            self.row("parent").replace("| `id` |", "| `name` |"),
        )
        self.assert_failure("primary-key mismatch for parent", model=model)

    def test_incorrect_composite_primary_key_order_fails(self):
        model = self.replace_row("pair", self.row("pair").replace("| `a, b` |", "| `b, a` |"))
        self.assert_failure("primary-key mismatch for pair", model=model)

    def test_contradictory_mermaid_primary_keys_fail(self):
        extra = """
```mermaid
erDiagram
  pair {
    TEXT b PK
    TEXT a PK
  }
```
"""
        model = self.model.replace(
            "## Data integrity and lifecycle", extra + "\n## Data integrity and lifecycle"
        )
        self.assert_failure("contradictory Mermaid primary-key declarations for pair", model=model)

    def test_missing_foreign_key_fails(self):
        model = self.model.replace(
            "| `pair_link.a`, `pair_link.b` | `pair.a`, `pair.b` | NOT NULL + NOT NULL | Required | NO ACTION |",
            "",
        )
        self.assert_failure("declared foreign keys missing", model=model)

    def test_obsolete_foreign_key_fails(self):
        model = self.model.replace(
            "## Application-managed associations",
            "| `link.id` | `parent.id` | NULL | Required | NO ACTION |\n\n"
            "## Application-managed associations",
        )
        self.assert_failure("obsolete declared foreign keys", model=model)

    def test_incorrect_composite_foreign_key_order_fails(self):
        model = self.model.replace(
            "`pair_link.a`, `pair_link.b` | `pair.a`, `pair.b`",
            "`pair_link.b`, `pair_link.a` | `pair.a`, `pair.b`",
        )
        self.assert_failure("foreign keys", model=model)

    def test_incorrect_deletion_action_fails(self):
        model = self.model.replace(
            "| NULL | Optional | CASCADE |", "| NULL | Optional | NO ACTION |"
        )
        self.assert_failure("foreign keys", model=model)

    def test_incorrect_declared_nullability_fails(self):
        model = self.model.replace(
            "| NULL | Optional | CASCADE |", "| NOT NULL | Optional | CASCADE |"
        )
        self.assert_failure("foreign keys", model=model)

    def test_stale_schema_version_fails(self):
        self.assert_failure("documented schema version 8", readme="Current schema version: `8`\n")

    def test_malformed_foreign_key_inventory_fails(self):
        model = self.model.replace(
            "| `link.parent_id` | `parent.id` | NULL | Optional | CASCADE |",
            "| `link.parent_id` | NULL | Optional | CASCADE |",
        )
        self.assert_failure("malformed foreign-key row", model=model)

    def test_duplicate_foreign_key_inventory_fails(self):
        row = "| `link.parent_id` | `parent.id` | NULL | Optional | CASCADE |"
        model = self.model.replace(row, row + "\n" + row)
        self.assert_failure("duplicate foreign-key inventory entry", model=model)

    def test_multiple_missing_foreign_keys_are_reported(self):
        model = self.model.replace(
            "| `link.parent_id` | `parent.id` | NULL | Optional | CASCADE |\n", ""
        ).replace(
            "| `pair_link.a`, `pair_link.b` | `pair.a`, `pair.b` | NOT NULL + NOT NULL | Required | NO ACTION |\n",
            "",
        )
        self.assert_failure("declared foreign keys missing", model=model)

    def test_multiple_obsolete_foreign_keys_are_reported(self):
        rows = (
            "| `link.id` | `parent.id` | NULL | Required | NO ACTION |\n"
            "| `pair.id` | `pair.a` | NULL | Required | NO ACTION |\n"
        )
        model = self.model.replace(
            "## Application-managed associations", rows + "\n## Application-managed associations"
        )
        self.assert_failure("obsolete declared foreign keys", model=model)

    def test_multiple_changed_foreign_keys_are_reported(self):
        model = self.model.replace(
            "| NULL | Optional | CASCADE |", "| NOT NULL | Optional | CASCADE |"
        ).replace(
            "| NOT NULL + NOT NULL | Required | NO ACTION |",
            "| NOT NULL + NOT NULL | Required | CASCADE |",
        )
        with self.assertRaises(checker.DocumentationError) as raised:
            self.validate(model=model)
        message = str(raised.exception)
        self.assertIn("foreign keys", message)
        self.assertIn("link.parent_id", message)
        self.assertIn("pair_link.a", message)

    def test_repeated_entity_missing_pk_after_valid_declaration_fails(self):
        extra = """
```mermaid
erDiagram
  pair {
    TEXT a
  }
```
"""
        self.assert_failure(
            "contradictory Mermaid primary-key declarations for pair",
            model=self.model + extra,
        )

    def test_repeated_entity_missing_pk_before_valid_declaration_fails(self):
        extra = """
```mermaid
erDiagram
  pair {
    TEXT a
  }
```
"""
        self.assert_failure(
            "contradictory Mermaid primary-key declarations for pair",
            model=extra + "\n" + self.model,
        )

    def test_unknown_entity_without_primary_key_fails(self):
        extra = """
```mermaid
erDiagram
  ghost {
    TEXT id
  }
```
"""
        self.assert_failure("non-table entities in ER diagrams: ghost", model=self.model + extra)

    def test_multiple_valid_declarations_of_an_entity_pass(self):
        block = self.model.split("```mermaid", 1)[1]
        self.validate(model=self.model + "\n```mermaid" + block)

    def test_malformed_foreign_key_fragment_fails(self):
        model = self.model.replace(
            "`link.parent_id` | `parent.id`",
            "`link.parent_id`, `invalid_reference` | `parent.id`",
        )
        self.assert_failure("malformed child reference", model=model)

    def test_duplicate_foreign_key_column_component_fails(self):
        model = self.model.replace(
            "`link.parent_id` | `parent.id`",
            "`link.parent_id`, `link.parent_id` | `parent.id`",
        )
        self.assert_failure("duplicate child column reference", model=model)

    def test_malformed_primary_key_list_fails(self):
        model = self.replace_row("pair", self.row("pair").replace("| `a, b` |", "| `a,` |"))
        self.assert_failure("malformed primary-key cell", model=model)

    def test_malformed_table_reference_column_count_fails(self):
        model = self.replace_row("parent", self.row("parent") + " Extra |")
        self.assert_failure("malformed table-reference row", model=model)

    def test_real_database_documentation_passes(self):
        output = StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            status = checker.main()
        self.assertEqual(status, 0, output.getvalue())


if __name__ == "__main__":
    unittest.main()
