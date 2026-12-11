# Roadmap

What drizzle-firebird plans next. Items come mostly from the README's [Limitations](README.md#limitations); things Firebird itself doesn't support (`UPDATE … FROM`, `INTERSECT`/`EXCEPT`, `DISTINCT ON`, …) are not on it.

## Done

- **0.12.0: packages in the schema and the kit.** `firebirdPackage()` with a header and a body; `generate`, `push`, `pull` and the filters handle them. The first release published by the [Publish to npm](.github/workflows/publish.yml) workflow.

## Next

- **PostgreSQL-only syntax caught early.** drizzle-orm's own operators such as `ilike`, `::` casts, array operators and `jsonb` functions reach Firebird unchanged and fail there. Reject them with a clear error that points to the Firebird equivalent (drizzle-firebird already exports its own `ilike`, `notIlike` and `containing`).
- **Untyped parameters in select lists.** `select ? from …` fails with "Data type unknown"; cast the parameter when its type is known from the column or value.
- **Large integers.** `BIGINT` and `INT128` beyond 2^53 lose precision unless the connection uses `numericMode: 'safe'` or `'string'`. Consider a safer default, or a per-column mode.

## Later

- Package details the kit doesn't read yet: `SQL SECURITY` (Firebird 4+) on packages and routines.
- Legacy UDFs (`DECLARE EXTERNAL FUNCTION`) in `pull`, read-only.
