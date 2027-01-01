---
name: schema-changes
description: How to change the database in a project watched by SchemaWatch. Use before writing a migration, adding or altering tables or columns, or changing an ORM schema, when SchemaWatch is connected.
---

Before:
- Call `get_schema` with the tables involved, or a search word to find them. Reuse what exists before adding a table or column.
- Tell the user in one or two lines what will change in the database and why.
- To rename, use a real rename. A drop plus an add loses the data.

After the migration runs:
- Call `report_change` with the feature, the reason in plain words, and the code files that depend on it.
- Start the `schemawatch:db-reviewer` agent only when SchemaWatch asks for it (`reviewNeeded`), with the change id. Several changes from one piece of work go to one reviewer run. Do not argue your case in its prompt.
- For each finding: fix it with a new migration and call `resolve_finding`, or tell the user why you disagree and let them decide. Do not dismiss a finding yourself.
- To undo, use the project's migration tool, not raw SQL. Warn first if data will be lost.
