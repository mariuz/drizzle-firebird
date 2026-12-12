# Roadmap

What drizzle-firebird plans next. Items come mostly from the README's [Limitations](README.md#limitations); things Firebird itself doesn't support (`UPDATE … FROM`, `INTERSECT`/`EXCEPT`, `DISTINCT ON`, …) are not on it.

## Done

- **0.12.0: packages in the schema and the kit.** `firebirdPackage()` with a header and a body; `generate`, `push`, `pull` and the filters handle them. The first release published by the [Publish to npm](.github/workflows/publish.yml) workflow.
- **0.12.1: drizzle-orm's `ilike` / `notIlike`** written as `lower(…) like lower(…)`; its array operators refused with a clear error.
- **0.12.2: values in select lists** cast to their types, so `select ?`, `name || ?` and `lower(?)` no longer fail with "Data type unknown".
- **0.13.0: large integers.** pools drizzle-firebird creates, and the browser client, use `numericMode: 'safe'`, so `BIGINT` and `NUMERIC` values beyond 2^53 read exactly.
- **0.13.0: SQL SECURITY.** `sqlSecurity: 'definer' | 'invoker'` on procedures, functions, packages and triggers (Firebird 4+), in `generate`, `push` and `pull`.
- **Table SQL SECURITY** (unreleased): `sqlSecurity('definer' | 'invoker')` in a table's extra config (Firebird 4+), in `generate`, `push` and `pull`.
- **Legacy UDFs in `pull`** (unreleased): their `DECLARE EXTERNAL FUNCTION` statements written into the schema module as a comment; `generate` and `push` leave them alone.

## Next

Nothing scheduled. Ideas and requests are welcome as GitHub issues.
