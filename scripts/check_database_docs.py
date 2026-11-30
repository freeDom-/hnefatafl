#!/usr/bin/env python3
"""Compare the documented database model with a freshly initialized schema.

This is a small, deterministic consistency check, not a schema generator or a
second schema authority. It verifies the canonical table inventory, documented
primary keys (including composite order), Mermaid PK declarations, the complete
declared foreign-key inventory (including composite column order, schema
nullability and ON DELETE), and the single documented current schema version.

SQLite internal tables and external Optuna study databases are not application
tables and are excluded. No network, production data or third-party package is
used beyond the application itself.
"""

from __future__ import annotations

import re
import sqlite3
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA_MODEL = ROOT / "docs/development/database/data-model.md"
DATABASE_README = ROOT / "docs/development/database/README.md"

PK_CELL = re.compile(r"^\|\s*`([a-z0-9_]+)`\s*\|(.*)\|\s*$")
COLUMN_REF = re.compile(r"`([a-z0-9_]+)\.([a-z0-9_]+)`")
SCHEMA_VERSION_TEXT = re.compile(r"Current schema version: `([0-9]+)`")
DELETE_ACTIONS = {"NO ACTION", "CASCADE", "SET NULL", "SET DEFAULT", "RESTRICT"}
SCHEMA_NULLABILITY = {"NULL", "NOT NULL"}


class DocumentationError(ValueError):
    """A malformed or inconsistent documentation fragment."""


@dataclass(frozen=True)
class TableEntry:
    table: str
    primary_key: tuple[str, ...]


@dataclass(frozen=True)
class ForeignKeyEntry:
    child_table: str
    child_columns: tuple[str, ...]
    parent_table: str
    parent_columns: tuple[str, ...]
    schema_nullability: tuple[str, ...]
    on_delete: str


def fail(message: str) -> int:
    print(f"Database documentation check failed: {message}", file=sys.stderr)
    return 1


def split_cells(line: str) -> list[str]:
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def parse_key_cell(cell: str) -> tuple[str, ...]:
    value = cell.replace("`", "").strip()
    value = value.split("(", 1)[0]
    value = value.replace("autoincrement", "")
    parts = value.split(",")
    if not parts or any(not part.strip() for part in parts):
        raise DocumentationError(f"malformed primary-key cell: {cell}")
    columns = tuple(part.strip() for part in parts)
    if any(not re.fullmatch(r"[a-z][a-z0-9_]*", column) for column in columns):
        raise DocumentationError(f"malformed primary-key cell: {cell}")
    return columns


def parse_table_reference(text: str) -> list[TableEntry]:
    if "## Table reference" not in text:
        raise DocumentationError("data-model.md has no '## Table reference' section")
    body = text.split("## Table reference", 1)[1].split("## Data integrity and lifecycle", 1)[0]
    entries: list[TableEntry] = []
    seen: set[str] = set()
    for line in body.splitlines():
        if not line.startswith("| `"):
            continue
        cells = split_cells(line)
        if len(cells) != 4:
            raise DocumentationError(f"malformed table-reference row: {line}")
        table = cells[0].strip("`")
        if not re.fullmatch(r"[a-z][a-z0-9_]*", table):
            raise DocumentationError(f"malformed table name in table reference: {line}")
        if table in seen:
            raise DocumentationError(f"duplicate canonical table row: {table}")
        seen.add(table)
        entries.append(TableEntry(table, parse_key_cell(cells[2])))
    if not entries:
        raise DocumentationError("table reference contains no table rows")
    return entries


def parse_diagram_primary_keys(text: str) -> dict[str, list[tuple[int, tuple[str, ...]]]]:
    declarations: dict[str, list[tuple[int, tuple[str, ...]]]] = {}
    for block_index, block in enumerate(re.findall(r"```mermaid\n(.*?)```", text, re.S), start=1):
        if "erDiagram" not in block:
            continue
        entity: str | None = None
        primary_key: list[str] = []
        for line in block.splitlines():
            header = re.match(r"^\s*([a-z0-9_]+)\s*\{\s*$", line)
            if header:
                entity = header.group(1)
                primary_key = []
                continue
            if entity is None:
                continue
            if line.strip() == "}":
                key = tuple(primary_key)
                previous = declarations.setdefault(entity, [])
                for earlier_block, earlier_key in previous:
                    if earlier_key != key:
                        raise DocumentationError(
                            f"contradictory Mermaid primary-key declarations for {entity} "
                            f"in diagrams {earlier_block} and {block_index}: "
                            f"{list(earlier_key)} vs {list(key)}"
                        )
                previous.append((block_index, key))
                entity = None
                continue
            attribute = re.match(
                r"^\s*(?:TEXT|INTEGER|REAL|BLOB)\s+([a-z0-9_]+)(?:\s+(.*))?$", line
            )
            if attribute:
                keys = (attribute.group(2) or "").replace(",", " ").split()
                if "PK" in keys:
                    primary_key.append(attribute.group(1))
    return declarations


def column_refs(cell: str, label: str) -> list[tuple[str, str]]:
    matches = list(COLUMN_REF.finditer(cell))
    if not matches:
        raise DocumentationError(f"malformed {label} reference: {cell}")
    cursor = 0
    for index, match in enumerate(matches):
        between = cell[cursor : match.start()]
        if index == 0:
            if between.strip():
                raise DocumentationError(f"malformed {label} reference: {cell}")
        elif not re.fullmatch(r"\s*,\s*", between):
            raise DocumentationError(f"malformed {label} reference: {cell}")
        cursor = match.end()
    if cell[cursor:].strip():
        raise DocumentationError(f"malformed {label} reference: {cell}")
    refs = [(match.group(1), match.group(2)) for match in matches]
    if len(set(refs)) != len(refs):
        raise DocumentationError(f"duplicate {label} column reference: {cell}")
    tables = {table for table, _ in refs}
    if len(tables) != 1:
        raise DocumentationError(f"{label} references more than one table: {cell}")
    return refs


def parse_foreign_keys(text: str) -> list[ForeignKeyEntry]:
    if "## Declared foreign keys" not in text:
        raise DocumentationError("data-model.md has no '## Declared foreign keys' section")
    body = text.split("## Declared foreign keys", 1)[1].split(
        "## Application-managed associations", 1
    )[0]
    entries: list[ForeignKeyEntry] = []
    seen: set[tuple[str, tuple[str, ...], str, tuple[str, ...]]] = set()
    for line in body.splitlines():
        if not line.startswith("| `"):
            continue
        cells = split_cells(line)
        if len(cells) != 5:
            raise DocumentationError(f"malformed foreign-key row: {line}")
        child = column_refs(cells[0], "child")
        parent = column_refs(cells[1], "parent")
        child_table = child[0][0]
        parent_table = parent[0][0]
        child_columns = tuple(column for _, column in child)
        parent_columns = tuple(column for _, column in parent)
        identity = (child_table, child_columns, parent_table, parent_columns)
        if identity in seen:
            raise DocumentationError(
                f"duplicate foreign-key inventory entry: {child_table}.{child_columns}"
            )
        seen.add(identity)
        nullability = tuple(part.strip() for part in cells[2].split(" + "))
        if len(nullability) != len(child_columns) or any(
            value not in SCHEMA_NULLABILITY for value in nullability
        ):
            raise DocumentationError(f"malformed schema-nullability cell: {cells[2]}")
        if cells[4] not in DELETE_ACTIONS:
            raise DocumentationError(f"unknown ON DELETE action: {cells[4]}")
        if not cells[3]:
            raise DocumentationError(f"missing application requirement: {line}")
        entries.append(
            ForeignKeyEntry(
                child_table,
                child_columns,
                parent_table,
                parent_columns,
                nullability,
                cells[4],
            )
        )
    if not entries:
        raise DocumentationError("foreign-key inventory contains no rows")
    return entries


def fk_sort_key(entry: ForeignKeyEntry) -> tuple[object, ...]:
    return (
        entry.child_table,
        entry.child_columns,
        entry.parent_table,
        entry.parent_columns,
        entry.schema_nullability,
        entry.on_delete,
    )


def fk_label(entry: ForeignKeyEntry) -> str:
    child = ", ".join(f"{entry.child_table}.{column}" for column in entry.child_columns)
    parent = ", ".join(f"{entry.parent_table}.{column}" for column in entry.parent_columns)
    return f"{child} -> {parent} ({entry.on_delete})"


def actual_primary_key(connection: sqlite3.Connection, table: str) -> tuple[str, ...]:
    rows = list(connection.execute(f'PRAGMA table_info("{table}")'))
    return tuple(row[1] for row in sorted(rows, key=lambda row: row[5]) if row[5] > 0)


def actual_foreign_keys(connection: sqlite3.Connection, tables: set[str]) -> list[ForeignKeyEntry]:
    entries: list[ForeignKeyEntry] = []
    columns_by_table: dict[str, dict[str, sqlite3.Row]] = {}
    for table in tables:
        columns_by_table[table] = {
            row[1]: row for row in connection.execute(f'PRAGMA table_info("{table}")')
        }
    for table in sorted(tables):
        grouped: dict[int, list[sqlite3.Row]] = {}
        for row in connection.execute(f'PRAGMA foreign_key_list("{table}")'):
            grouped.setdefault(int(row[0]), []).append(row)
        for rows in grouped.values():
            rows.sort(key=lambda row: row[1])
            parent_table = rows[0][2]
            parent_columns = tuple(row[4] for row in rows)
            child_columns = tuple(row[3] for row in rows)
            nullability = tuple(
                "NOT NULL" if columns_by_table[table][column][3] else "NULL"
                for column in child_columns
            )
            entries.append(
                ForeignKeyEntry(
                    table,
                    child_columns,
                    parent_table,
                    parent_columns,
                    nullability,
                    rows[0][6],
                )
            )
    return entries


def schema_version(readme: str) -> int:
    versions = SCHEMA_VERSION_TEXT.findall(readme)
    if len(versions) != 1:
        raise DocumentationError(
            "Database README must contain exactly one 'Current schema version: `N`' "
            f"reference (found {len(versions)})"
        )
    return int(versions[0])


def validate(
    connection: sqlite3.Connection,
    data_model_text: str,
    readme_text: str,
    application_version: int,
) -> None:
    actual_tables = {
        row[0]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
        )
    }
    if not actual_tables:
        raise DocumentationError("fresh schema contained no application tables")

    tables = parse_table_reference(data_model_text)
    documented_tables = {entry.table for entry in tables}
    missing = sorted(actual_tables - documented_tables)
    obsolete = sorted(documented_tables - actual_tables)
    if missing:
        raise DocumentationError(f"tables missing from the table reference: {', '.join(missing)}")
    if obsolete:
        raise DocumentationError(f"obsolete tables in the table reference: {', '.join(obsolete)}")
    for entry in tables:
        actual = actual_primary_key(connection, entry.table)
        if entry.primary_key != actual:
            raise DocumentationError(
                f"primary-key mismatch for {entry.table}: "
                f"documented {list(entry.primary_key)}, actual {list(actual)}"
            )

    declarations = parse_diagram_primary_keys(data_model_text)
    missing_entities = sorted(actual_tables - set(declarations))
    if missing_entities:
        raise DocumentationError(
            f"tables missing primary-key declarations from ER diagrams: "
            f"{', '.join(missing_entities)}"
        )
    extra_entities = sorted(set(declarations) - actual_tables)
    if extra_entities:
        raise DocumentationError(f"non-table entities in ER diagrams: {', '.join(extra_entities)}")
    for table, values in declarations.items():
        actual = actual_primary_key(connection, table)
        for block_index, key in values:
            if key != actual:
                raise DocumentationError(
                    f"Mermaid primary-key mismatch for {table} in diagram {block_index}: "
                    f"documented {list(key)}, actual {list(actual)}"
                )

    documented_fks = parse_foreign_keys(data_model_text)
    actual_fks = actual_foreign_keys(connection, actual_tables)
    missing_fks = sorted(set(actual_fks) - set(documented_fks), key=fk_sort_key)
    obsolete_fks = sorted(set(documented_fks) - set(actual_fks), key=fk_sort_key)
    if missing_fks:
        raise DocumentationError(
            "declared foreign keys missing from the relationship table: "
            + "; ".join(fk_label(entry) for entry in missing_fks)
        )
    if obsolete_fks:
        raise DocumentationError(
            "obsolete declared foreign keys in the relationship table: "
            + "; ".join(fk_label(entry) for entry in obsolete_fks)
        )

    documented_version = schema_version(readme_text)
    actual_version = int(connection.execute("PRAGMA user_version").fetchone()[0])
    if documented_version != actual_version:
        raise DocumentationError(
            f"documented schema version {documented_version} does not match "
            f"PRAGMA user_version {actual_version}"
        )
    if documented_version != application_version:
        raise DocumentationError(
            f"documented schema version {documented_version} does not match "
            f"application SCHEMA_VERSION {application_version}"
        )


def main() -> int:
    if not DATA_MODEL.is_file():
        return fail(f"missing {DATA_MODEL.relative_to(ROOT)}")
    if not DATABASE_README.is_file():
        return fail(f"missing {DATABASE_README.relative_to(ROOT)}")
    data_model_text = DATA_MODEL.read_text(encoding="utf-8")
    readme_text = DATABASE_README.read_text(encoding="utf-8")
    with tempfile.TemporaryDirectory(prefix="hnefatafl-db-docs-") as directory:
        from hnefatafl.storage import SCHEMA_VERSION, Store

        path = Path(directory) / "hnefatafl.sqlite3"
        Store(path)
        connection = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
        try:
            validate(connection, data_model_text, readme_text, SCHEMA_VERSION)
            table_count = connection.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
            ).fetchone()[0]
            fk_count = len(parse_foreign_keys(data_model_text))
        except DocumentationError as error:
            return fail(str(error))
        finally:
            connection.close()
    print(
        "Database documentation OK: "
        f"{table_count} application tables, {fk_count} declared foreign keys, "
        "schema version, primary keys, diagram declarations and relationship "
        "nullability/deletion actions match a fresh schema."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
