#!/usr/bin/env python3
"""Compare the documented database model with a freshly initialized schema.

This is intentionally a small consistency check, not a schema generator. It uses
the application's real Store migration path in a disposable temporary directory,
then verifies:

* every table in the canonical table reference exists and no obsolete table is
  documented;
* every documented primary key matches PRAGMA table_info;
* every diagram entity is a real application table;
* the declared foreign-key table matches PRAGMA foreign_key_list exactly.

SQLite internal tables and external Optuna study databases are not application
tables and are excluded. No network, production data or third-party package is
used beyond the application itself.
"""

from __future__ import annotations

import re
import sqlite3
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA_MODEL = ROOT / "docs/development/database/data-model.md"


def fail(message: str) -> int:
    print(f"Database documentation check failed: {message}", file=sys.stderr)
    return 1


def main() -> int:
    if not DATA_MODEL.is_file():
        return fail(f"missing {DATA_MODEL.relative_to(ROOT)}")
    text = DATA_MODEL.read_text(encoding="utf-8")
    with tempfile.TemporaryDirectory(prefix="hnefatafl-db-docs-") as directory:
        from hnefatafl.storage import Store

        path = Path(directory) / "hnefatafl.sqlite3"
        Store(path)
        connection = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
        try:
            actual_tables = {
                row[0]
                for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                )
            }
            if not actual_tables:
                return fail("fresh schema contained no application tables")

            reference = text.split("## Table reference", 1)
            if len(reference) != 2:
                return fail("data-model.md has no '## Table reference' section")
            reference_body = reference[1].split("## Data integrity and lifecycle", 1)[0]
            documented_tables = set(
                re.findall(r"^\| `([a-z0-9_]+)` \|", reference_body, re.MULTILINE)
            )
            missing = sorted(actual_tables - documented_tables)
            obsolete = sorted(documented_tables - actual_tables)
            if missing:
                return fail(f"tables missing from the table reference: {', '.join(missing)}")
            if obsolete:
                return fail(f"obsolete tables in the table reference: {', '.join(obsolete)}")

            diagram_entities: set[str] = set()
            documented_pks: dict[str, set[str]] = {}
            for block in re.findall(r"```mermaid\n(.*?)```", text, re.S):
                if "erDiagram" not in block:
                    continue
                entity: str | None = None
                for line in block.splitlines():
                    header = re.match(r"^\s*([a-z0-9_]+)\s*\{\s*$", line)
                    if header:
                        entity = header.group(1)
                        diagram_entities.add(entity)
                        documented_pks.setdefault(entity, set())
                        continue
                    if entity is None:
                        continue
                    if line.strip() == "}":
                        entity = None
                        continue
                    attribute = re.match(
                        r"^\s*(?:TEXT|INTEGER|REAL|BLOB)\s+([a-z0-9_]+)(?:\s+(.*))?$",
                        line,
                    )
                    if attribute:
                        keys = (attribute.group(2) or "").replace(",", " ").split()
                        if "PK" in keys:
                            documented_pks[entity].add(attribute.group(1))

            missing_entities = sorted(actual_tables - diagram_entities)
            if missing_entities:
                return fail(f"tables missing from ER diagrams: {', '.join(missing_entities)}")
            extra_entities = sorted(diagram_entities - actual_tables)
            if extra_entities:
                return fail(f"non-table entities in ER diagrams: {', '.join(extra_entities)}")

            for table in sorted(actual_tables):
                actual_pks = {
                    row[1]
                    for row in connection.execute(f'PRAGMA table_info("{table}")')
                    if row[5] > 0
                }
                if documented_pks.get(table) != actual_pks:
                    return fail(
                        f"primary key mismatch for {table}: "
                        f"documented {sorted(documented_pks.get(table, []))}, "
                        f"actual {sorted(actual_pks)}"
                    )

            fk_section = text.split("## Declared foreign keys", 1)
            if len(fk_section) != 2:
                return fail("data-model.md has no '## Declared foreign keys' section")
            fk_body = fk_section[1].split("## Application-managed associations", 1)[0]
            documented_fks: set[tuple[str, tuple[str, ...], str, tuple[str, ...]]] = set()
            for line in fk_body.splitlines():
                if not line.startswith("| `"):
                    continue
                cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
                if len(cells) < 2:
                    continue
                child_refs = re.findall(r"`([a-z0-9_]+)\.([a-z0-9_]+)`", cells[0])
                parent_refs = re.findall(r"`([a-z0-9_]+)\.([a-z0-9_]+)`", cells[1])
                if not child_refs or not parent_refs:
                    continue
                child_tables = {table for table, _ in child_refs}
                parent_tables = {table for table, _ in parent_refs}
                if len(child_tables) != 1 or len(parent_tables) != 1:
                    return fail(f"ambiguous foreign-key row: {line}")
                documented_fks.add(
                    (
                        child_refs[0][0],
                        tuple(column for _, column in child_refs),
                        parent_refs[0][0],
                        tuple(column for _, column in parent_refs),
                    )
                )

            actual_fks: set[tuple[str, tuple[str, ...], str, tuple[str, ...]]] = set()
            for table in actual_tables:
                grouped: dict[int, list[tuple[int, str, str, str]]] = {}
                for row in connection.execute(f'PRAGMA foreign_key_list("{table}")'):
                    # id, seq, referenced table, from column, to column
                    grouped.setdefault(int(row[0]), []).append(
                        (int(row[1]), row[2], row[3], row[4])
                    )
                for entries in grouped.values():
                    entries.sort()
                    actual_fks.add(
                        (
                            table,
                            tuple(entry[2] for entry in entries),
                            entries[0][1],
                            tuple(entry[3] for entry in entries),
                        )
                    )

            missing_fks = sorted(actual_fks - documented_fks)
            obsolete_fks = sorted(documented_fks - actual_fks)
            if missing_fks:
                return fail(
                    f"declared foreign keys missing from the relationship table: {missing_fks}"
                )
            if obsolete_fks:
                return fail(
                    f"obsolete declared foreign keys in the relationship table: {obsolete_fks}"
                )
        finally:
            connection.close()

    print(
        "Database documentation OK: "
        f"{len(actual_tables)} application tables, "
        f"{len(documented_fks)} declared foreign keys, "
        "all primary keys and diagram entities match a fresh schema."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
